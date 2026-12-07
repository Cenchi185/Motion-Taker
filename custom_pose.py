import math
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

import cv2
import mediapipe as mp
import numpy as np
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from mediapipe.tasks.python import BaseOptions, vision
from pydantic import BaseModel, Field, ValidationError

from nonhuman_tracking import animal_pose, clicked_object, object_features, collect_gray, track_points

router = APIRouter(prefix="/api/custom")
MODEL = Path(__file__).parent / "assets/models/pose_landmarker_full.task"
BODY = [11, 12, 23, 24]
TRACKING_POINTS = [0, 11, 12, 13, 14, 23, 24, 25, 26]


class TrackRequest(BaseModel):
    kind: Literal['human', 'animal', 'object'] = 'human'
    start: float = Field(ge=0, allow_inf_nan=False)
    end: float = Field(gt=0, allow_inf_nan=False)
    anchor_time: float = Field(ge=0, allow_inf_nan=False)
    anchor: list[tuple[float, float, float]] = Field(min_length=1, max_length=33)
    edits: dict[int, tuple[float, float]] = Field(max_length=33)


def options(mode):
    return vision.PoseLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=str(MODEL)), running_mode=mode, num_poses=4
    )


def infer(detector, bgr, timestamp=None):
    height, width = bgr.shape[:2]
    scale = min(1.0, 960 / max(width, height))
    if scale < 1.0:
        bgr = cv2.resize(bgr, (max(1, round(width * scale)), max(1, round(height * scale))))
    image = mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB))
    result = detector.detect(image) if timestamp is None else detector.detect_for_video(image, timestamp)
    poses = []
    for image_points, world_points in zip(result.pose_landmarks, result.pose_world_landmarks):
        image = np.asarray([
            [p.x, p.y, min(p.visibility or 0, p.presence or 0) if 0 <= p.x <= 1 and 0 <= p.y <= 1 else 0]
            for p in image_points
        ])
        world = np.asarray([[p.x, -p.y, -p.z, image[index, 2]] for index, p in enumerate(world_points)])
        if image.shape == (33, 3) and world.shape == (33, 4) and np.isfinite(image).all() and np.isfinite(world).all():
            poses.append((image, world))
    return poses


def click_cost(points, click):
    visible = points[points[:, 2] > 0.45, :2]
    if len(visible) < 4:
        return math.inf
    low, high = visible.min(axis=0), visible.max(axis=0)
    outside = np.linalg.norm(click - np.clip(click, low, high))
    if outside > 0.05:
        return math.inf
    midpoint = (low + high) / 2
    return outside * 3 + np.linalg.norm(click - midpoint) * 0.4 + np.min(np.linalg.norm(visible - click, axis=1))


@router.post("/pose")
def preview_pose(frame: UploadFile = File(...), x: float = Form(...), y: float = Form(...),
                 kind: Literal["human", "animal", "object"] = Form("human"), region: str | None = Form(None)):
    if not (0 <= x <= 1 and 0 <= y <= 1):
        raise HTTPException(422, "영상 안에서 대상을 클릭해 주세요.")
    raw = frame.file.read(3 * 1024 * 1024 + 1)
    if len(raw) > 3 * 1024 * 1024:
        raise HTTPException(413, "프레임 이미지가 너무 커요.")
    decoded = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    if decoded is None:
        raise HTTPException(422, "이 프레임을 읽을 수 없어요.")
    if kind == "object" and region is None:
        try:
            points, edges, outline = clicked_object(decoded, x, y)
        except (cv2.error, RuntimeError, ValueError):
            raise HTTPException(422, "클릭한 물체의 경계를 찾지 못했어요. 영역을 드래그해 보세요.") from None
        if not outline:
            raise HTTPException(422, "클릭한 물체의 경계를 찾지 못했어요. 물체 안쪽을 클릭하거나 영역을 드래그해 보세요.")
        if not points:
            raise HTTPException(422, "물체 경계는 찾았지만 추적할 무늬나 모서리가 부족해요. 특징점 편집 모드에서 점을 추가할 수 있어요.")
        return {"points": points, "edges": edges, "outline": outline}

    if kind != "human":
        try:
            box = [float(value) for value in (region or "").split(",")]
            x0, y0, x1, y1 = box
            if not (0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1 and
                    (x1 - x0) * decoded.shape[1] >= 12 and (y1 - y0) * decoded.shape[0] >= 12):
                raise ValueError
        except ValueError:
            raise HTTPException(422, "영상에서 대상을 둘러싸는 영역을 드래그해 주세요.") from None
        try:
            points, edges = (animal_pose if kind == "animal" else object_features)(decoded, box)
        except cv2.error:
            raise HTTPException(422, "선택한 영역의 관절이나 특징점을 읽지 못했어요.") from None
        if sum(point[2] >= 0.2 for point in points) < 2:
            raise HTTPException(422, "추적할 점이 부족해요. 대상이 잘 보이는 영역을 더 넓게 선택해 주세요.")
        return {"points": points, "edges": edges}

    with vision.PoseLandmarker.create_from_options(options(vision.RunningMode.IMAGE)) as detector:
        poses = infer(detector, decoded)
    click = np.asarray([x, y])
    scored = [(click_cost(image, click), image) for image, _ in poses]
    if not scored or not math.isfinite(minimum := min(cost for cost, _ in scored)):
        raise HTTPException(422, "클릭한 위치 주변에서 사람의 관절을 찾지 못했어요.")
    pose = next(image for cost, image in scored if cost == minimum)
    return {"points": pose.tolist(), "people": len(poses)}


def track_cost(previous, candidate):
    visible = [index for index in TRACKING_POINTS if min(previous[index, 2], candidate[index, 2]) >= 0.4]
    if len(visible) < 3:
        visible = [index for index in range(33) if min(previous[index, 2], candidate[index, 2]) >= 0.4]
    if len(visible) < 3:
        return math.inf
    a = previous[visible, :2]
    b = candidate[visible, :2]
    return float(np.median(np.linalg.norm(a - b, axis=1)))


def best_match(poses, previous, limit, ambiguity):
    scores = sorted((track_cost(previous, image), index) for index, (image, _) in enumerate(poses))
    if not scores or scores[0][0] > limit:
        return None
    if ambiguity and len(scores) > 1 and scores[1][0] - scores[0][0] < 0.012:
        return None
    return poses[scores[0][1]]


def track_seed(frames, anchor):
    anchor_index = min(range(len(frames)), key=lambda index: abs(frames[index][0] - anchor.anchor_time))
    reference = np.asarray(anchor.anchor)
    chosen = [None] * len(frames)
    seed = best_match(frames[anchor_index][1], reference, 0.14, True)
    if seed is None:
        return chosen, anchor_index
    chosen[anchor_index] = seed
    for step in (-1, 1):
        previous = seed[0]
        last_time = frames[anchor_index][0]
        for index in range(anchor_index + step, len(frames) if step > 0 else -1, step):
            time, poses = frames[index]
            gap = abs(time - last_time)
            if gap > 0.55:
                break
            match = best_match(poses, previous, min(0.10, 0.037 + gap * 0.19), True)
            if match is not None:
                chosen[index] = match
                previous = match[0]
                last_time = time
    return chosen, anchor_index


def apply_edits(frames, chosen, anchor_index, edits, aspect):
    if not edits:
        return
    anchor_time = frames[anchor_index][0]
    anchor_image, anchor_world = chosen[anchor_index]
    pixel_aspect = np.asarray([aspect, 1])
    src = anchor_image[BODY, :2] * pixel_aspect
    dst = anchor_world[BODY, :2]
    image_torso = np.linalg.norm(src[:2].mean(axis=0) - src[2:].mean(axis=0))
    world_torso = np.linalg.norm(dst[:2].mean(axis=0) - dst[2:].mean(axis=0))
    scale = world_torso / image_torso if image_torso > 0.015 else 1
    scale = min(4.0, max(0.1, scale))
    changes = {joint: np.asarray(position) - anchor_image[joint, :2] for joint, position in edits.items()}
    for (time, _), matched in zip(frames, chosen):
        if matched is None:
            continue
        factor = max(0.0, 1 - abs(time - anchor_time) / 0.25)
        if not factor:
            continue
        image, world = matched
        for joint, delta in changes.items():
            image[joint, :2] = np.clip(image[joint, :2] + delta * factor, 0, 1)
            world[joint, :2] += delta * [aspect, -1] * factor * scale
            image[joint, 2] = world[joint, 3] = max(image[joint, 2], 0.9 * factor)


def collect(path, request):
    capture = cv2.VideoCapture(str(path))
    frames = []
    try:
        fps = capture.get(cv2.CAP_PROP_FPS)
        if not capture.isOpened() or not 0 < fps <= 240:
            raise HTTPException(422, "이 영상을 읽을 수 없어요.")
        width = capture.get(cv2.CAP_PROP_FRAME_WIDTH)
        height = capture.get(cv2.CAP_PROP_FRAME_HEIGHT)
        aspect = width / height if height > 0 else 1
        start = math.ceil(request.start * fps - 1e-8)
        end = math.ceil(request.end * fps - 1e-8)
        if start and not capture.set(cv2.CAP_PROP_POS_FRAMES, start):
            raise HTTPException(422, "선택한 구간으로 이동할 수 없어요.")
        stride = max(1, round(fps / 24))
        with vision.PoseLandmarker.create_from_options(options(vision.RunningMode.VIDEO)) as detector:
            for index in range(start, end):
                ok, bgr = capture.read()
                if not ok:
                    break
                # Include the exact seed frame even when the regular sample stride would skip it.
                if (index - start) % stride and index != round(request.anchor_time * fps):
                    continue
                time = index / fps
                frames.append((time, infer(detector, bgr, round((time - request.start) * 1000))))
    finally:
        capture.release()
    return frames, aspect


@router.post("/extract")
def extract_custom(video: UploadFile = File(...), settings: str = Form(...)):
    try:
        if len(settings) > 16000:
            raise ValueError
        request = TrackRequest.model_validate_json(settings)
        if not (request.start <= request.anchor_time <= request.end <= request.start + 15.00001):
            raise ValueError
        if (request.kind == 'human' and len(request.anchor) != 33) or (request.kind == 'animal' and len(request.anchor) != 17):
            raise ValueError
        if not all(math.isfinite(value) for point in request.anchor for value in point):
            raise ValueError
        if any(joint not in range(len(request.anchor)) or not all(0 <= value <= 1 for value in point) for joint, point in request.edits.items()):
            raise ValueError
    except (ValidationError, ValueError):
        raise HTTPException(422, "대상을 고른 프레임을 포함해 최대 15초 구간을 선택해 주세요.") from None

    suffix = Path(video.filename or "").suffix.lower()
    if suffix not in {".mp4", ".webm", ".mov", ".m4v"}:
        raise HTTPException(415, "MP4, WebM, MOV 또는 M4V 영상을 사용해 주세요.")
    with TemporaryDirectory() as directory:
        path = Path(directory) / ("video" + suffix)
        with path.open("wb") as output:
            size = 0
            while chunk := video.file.read(1024 * 1024):
                size += len(chunk)
                if size > 100 * 1024 * 1024:
                    raise HTTPException(413, "100MB 이하의 영상을 사용해 주세요.")
                output.write(chunk)
        if request.kind == 'human':
            frames, aspect = collect(path, request)
        else:
            frames = collect_gray(path, request.start, request.end, request.anchor_time)
    if len(frames) < 2:
        raise HTTPException(422, "추적하기에 영상 구간이 너무 짧아요.")
    if request.kind != 'human':
        tracked_points = track_points(frames, request.anchor_time, request.anchor, request.edits)
        tracked = sum(frame is not None for frame in tracked_points)
        if tracked < 2:
            raise HTTPException(422, "선택한 점이 이어서 보이는 구간을 찾지 못했어요.")
        times = [round(time - request.start, 5) for time, _ in frames]
        return {
            "duration": request.end - request.start, "tracked": tracked,
            "image_samples": [[time, frame or []] for time, frame in zip(times, tracked_points)],
            "samples": [[time, []] for time in times],
        }
    chosen, anchor_index = track_seed(frames, request)
    tracked = sum(pose is not None for pose in chosen)
    if tracked < 2:
        raise HTTPException(422, "선택한 사람을 이어서 추적하지 못했어요. 사람이 잘 보이는 프레임에서 다시 선택해 주세요.")
    apply_edits(frames, chosen, anchor_index, request.edits, aspect)
    return {
        "duration": request.end - request.start,
        "tracked": tracked,
        "image_samples": [[round(time - request.start, 5), pose[0].tolist() if pose is not None else []]
                          for (time, _), pose in zip(frames, chosen)],
        "samples": [[round(time - request.start, 5), pose[1].tolist() if pose is not None else []]
                    for (time, _), pose in zip(frames, chosen)],
    }
