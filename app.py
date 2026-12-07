import math
from contextlib import ExitStack
from itertools import product
from pathlib import Path
from tempfile import TemporaryDirectory

import cv2
import mediapipe as mp
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from mediapipe.tasks.python import BaseOptions, vision

from arm_recovery import repair_arm_overlaps
from custom_pose import router as custom_pose_router

ROOT = Path(__file__).parent
MAX_BYTES = 100 * 1024 * 1024
MAX_SECONDS = 15
app = FastAPI()
app.include_router(custom_pose_router)
app.mount("/ui", StaticFiles(directory=ROOT / "web"))
app.mount("/three", StaticFiles(directory=ROOT / "node_modules/three"))
app.mount("/models", StaticFiles(directory=ROOT / "assets/models"))
app.mount("/samples", StaticFiles(directory=ROOT / "assets/samples"))


@app.get("/")
def index():
    return FileResponse(ROOT / "web/index.html")


@app.post("/api/extract")
def extract(
    video: UploadFile = File(...), start: float = Form(0), end: float | None = Form(None),
    include_hands: bool = Form(False),
):
    if not math.isfinite(start) or start < 0 or (
        end is not None and (not math.isfinite(end) or not start < end <= start + MAX_SECONDS)
    ):
        raise HTTPException(422, "시작과 끝을 확인해 주세요. 추출 구간은 최대 15초예요.")
    suffix = Path(video.filename or "").suffix.lower()
    if suffix not in {".mp4", ".webm", ".mov", ".m4v"}:
        raise HTTPException(415, "MP4, WebM, MOV 또는 M4V 영상을 사용해 주세요.")
    with TemporaryDirectory() as directory:
        path = Path(directory) / ("video" + suffix)
        with path.open("wb") as output:
            size = 0
            while chunk := video.file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_BYTES:
                    raise HTTPException(413, "100MB 이하의 영상을 사용해 주세요.")
                output.write(chunk)
        return extract_frames(path, start, end, include_hands)


def match_hands(result, pose, aspect):
    candidates = list(zip(result.hand_landmarks, result.hand_world_landmarks, result.handedness))
    if len(pose) != 33 or not candidates:
        return {}
    choices = []
    for side, wrist in (("left", 15), ("right", 16)):
        matches = [(None, 0.2)]
        x, y, confidence = pose[wrist]
        if confidence >= 0.45:
            for index, (image, world, labels) in enumerate(candidates):
                if len(image) != 21 or len(world) != 21 or not labels:
                    continue
                hand = labels[0]
                delta = math.hypot((image[0].x - x) * aspect, image[0].y - y)
                span = math.hypot((image[9].x - image[0].x) * aspect, image[9].y - image[0].y)
                if span < 0.008 or delta > max(0.035, min(0.095, span * 1.35)):
                    continue
                penalty = 0.045 * hand.score if (hand.category_name or "").lower() != side else 0
                matches.append((index, delta + penalty))
        choices.append(matches)
    combinations = (
        (left, right) for left, right in product(*choices)
        if left[0] is None or right[0] is None or left[0] != right[0]
    )
    assigned = min(combinations, key=lambda match: match[0][1] + match[1][1])
    output = {}
    for side, (index, _) in zip(("left", "right"), assigned):
        if index is not None:
            points = [[joint.x, -joint.y, -joint.z] for joint in candidates[index][1]]
            if all(math.isfinite(value) for point in points for value in point):
                output[side] = points
    return output


def extract_frames(path, start, end, include_hands=False):
    capture = cv2.VideoCapture(str(path))
    samples = []
    image_samples = []
    hand_samples = []
    detected = 0
    try:
        fps = capture.get(cv2.CAP_PROP_FPS)
        if not capture.isOpened() or not 0 < fps <= 240:
            raise HTTPException(422, "영상을 읽을 수 없어요. MP4 또는 WebM으로 다시 저장해 주세요.")
        width = capture.get(cv2.CAP_PROP_FRAME_WIDTH)
        height = capture.get(cv2.CAP_PROP_FRAME_HEIGHT)
        aspect = width / height if height > 0 else 0
        frame_count = capture.get(cv2.CAP_PROP_FRAME_COUNT)
        duration = frame_count / fps if frame_count > 0 else None
        if duration is not None and start >= duration:
            raise HTTPException(422, "시작점이 영상 길이를 벗어났어요.")
        stop_time = end if end is not None else start + MAX_SECONDS
        if duration is not None:
            stop_time = min(stop_time, duration)
        first_frame = math.ceil(start * fps - 1e-8)
        stop_frame = math.ceil(stop_time * fps - 1e-8)
        frame_index = first_frame
        if first_frame and not capture.set(cv2.CAP_PROP_POS_FRAMES, first_frame):
            raise HTTPException(422, "지정한 구간으로 이동할 수 없어요. MP4로 다시 시도해 주세요.")
        options = vision.PoseLandmarkerOptions(
            base_options=BaseOptions(
                model_asset_path=str(ROOT / "assets/models/pose_landmarker_full.task")
            ),
            running_mode=vision.RunningMode.VIDEO,
        )
        stride = max(1, round(fps / 24))
        with ExitStack() as stack:
            detector = stack.enter_context(vision.PoseLandmarker.create_from_options(options))
            hand_detector = None
            if include_hands:
                hand_options = vision.HandLandmarkerOptions(
                    base_options=BaseOptions(
                        model_asset_path=str(ROOT / "assets/models/hand_landmarker.task")
                    ),
                    running_mode=vision.RunningMode.VIDEO,
                    num_hands=2,
                )
                hand_detector = stack.enter_context(vision.HandLandmarker.create_from_options(hand_options))
            while frame_index < stop_frame:
                ok, frame = capture.read()
                if not ok:
                    break
                time = max(0, frame_index / fps - start)
                offset = frame_index - first_frame
                frame_index += 1
                if offset % stride:
                    continue
                height, width = frame.shape[:2]
                ratio = min(1, 720 / max(height, width))
                if ratio < 1:
                    frame = cv2.resize(frame, (round(width * ratio), round(height * ratio)))
                image = mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
                result = detector.detect_for_video(image, round(time * 1000))
                points = []
                image_landmarks = []
                if result.pose_world_landmarks:
                    detected += 1
                    joints = result.pose_world_landmarks[0]
                    image_points = result.pose_landmarks[0]
                    for joint, image_point in zip(joints, image_points):
                        visible = 0 <= image_point.x <= 1 and 0 <= image_point.y <= 1
                        confidence = min(joint.visibility or 0, joint.presence or 0) if visible else 0
                        points.append([joint.x, -joint.y, -joint.z, confidence])
                        score = min(image_point.visibility or 0, image_point.presence or 0) if visible else 0
                        image_landmarks.append([image_point.x, image_point.y, score])
                timestamp = round(time, 5)
                samples.append([timestamp, points])
                image_samples.append([timestamp, image_landmarks])
                if hand_detector is not None:
                    hands = hand_detector.detect_for_video(image, round(time * 1000))
                    hand_samples.append([timestamp, match_hands(hands, image_landmarks, aspect)])
    finally:
        capture.release()
    if detected < 2:
        raise HTTPException(422, "사람의 자세를 충분히 찾지 못했어요. 전신이 잘 보이는 영상을 사용해 주세요.")
    arm_repairs = repair_arm_overlaps(samples, image_samples, aspect)
    return {
        "arm_repair_frames": arm_repairs,
        "duration": min(stop_time, frame_index / fps) - start,
        "samples": samples,
        "image_samples": image_samples,
        **({"hand_samples": hand_samples} if include_hands else {}),
    }
