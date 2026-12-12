"""AP-10K pose initialization and bidirectional 2D point tracking."""

import math
from functools import lru_cache
from pathlib import Path
from threading import Lock

import cv2
import mediapipe as mp
import numpy as np
from mediapipe.tasks.python import BaseOptions, vision

MODEL = Path(__file__).parent / "assets/models/rtmpose-ap10k.onnx"
MEAN = np.asarray([123.675, 116.28, 103.53], dtype=np.float32)
STD = np.asarray([58.395, 57.12, 57.375], dtype=np.float32)
MODEL_LOCK = Lock()
ANIMAL_EDGES = [
    [0, 2], [1, 2], [0, 3], [1, 3], [3, 4],
    [3, 5], [5, 6], [6, 7], [3, 8], [8, 9], [9, 10],
    [4, 11], [11, 12], [12, 13], [4, 14], [14, 15], [15, 16],
]


# 동물 포즈 모델을 한 번 읽어 재사용합니다
@lru_cache(maxsize=1)
def animal_net():
    return cv2.dnn.readNetFromONNX(str(MODEL))


# 동물 영역에서 17개 관절을 검출해 화면 좌표로 반환합니다
def animal_pose(frame, region):
    height, width = frame.shape[:2]
    x0, y0, x1, y1 = np.asarray(region) * [width, height, width, height]
    center = np.asarray([(x0 + x1) / 2, (y0 + y1) / 2])
    side = 1.25 * max(x1 - x0, y1 - y0)
    left, top = center - side / 2
    scale = 256 / side
    transform = np.float32([[scale, 0, -left * scale], [0, scale, -top * scale]])
    crop = cv2.warpAffine(frame, transform, (256, 256), flags=cv2.INTER_LINEAR)
    rgb = cv2.cvtColor(crop, cv2.COLOR_BGR2RGB).astype(np.float32)
    tensor = np.ascontiguousarray(((rgb - MEAN) / STD).transpose(2, 0, 1)[None, ...])
    with MODEL_LOCK:
        net = animal_net()
        net.setInput(tensor)
        horizontal, vertical = net.forward(["simcc_x", "simcc_y"])
    xs, ys = horizontal[0].argmax(axis=1), vertical[0].argmax(axis=1)
    score = np.minimum(horizontal[0].max(axis=1), vertical[0].max(axis=1)).clip(0, 1)
    points = np.column_stack(((xs / (2 * scale) + left) / width,
                              (ys / (2 * scale) + top) / height, score))
    inside = (points[:, :2] >= 0).all(axis=1) & (points[:, :2] <= 1).all(axis=1)
    points[~inside, 2] = 0
    return points.tolist(), ANIMAL_EDGES


# 이미지에서 추적하기 좋은 모서리를 찾습니다
def feature_points(gray, mask, minimum_size):
    corners = cv2.goodFeaturesToTrack(
        gray, maxCorners=12, qualityLevel=0.025, minDistance=max(6, minimum_size / 9),
        mask=mask, blockSize=5,
    )
    return corners.reshape(-1, 2) if corners is not None else np.empty((0, 2))


# 특징점을 정규화하고 가까운 점끼리 연결합니다
def feature_graph(pixels, width, height):
    if not len(pixels):
        return [], []
    edges, reached = [], {0}
    while len(reached) < len(pixels):
        _, a, b = min((np.linalg.norm(pixels[a] - pixels[b]), a, b)
                      for a in reached for b in range(len(pixels)) if b not in reached)
        edges.append([a, b])
        reached.add(b)
    normalized = pixels / [width, height]
    return np.column_stack((normalized, np.ones(len(pixels)))).tolist(), edges


# 선택한 물체 영역의 특징점을 찾습니다
def object_features(frame, region):
    height, width = frame.shape[:2]
    x0, y0, x1, y1 = np.rint(np.asarray(region) * [width, height, width, height]).astype(int)
    gray = cv2.cvtColor(frame[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY)
    return feature_graph(feature_points(gray, None, min(gray.shape)) + [x0, y0], width, height)


# 클릭 위치를 포함하는 물체 윤곽과 특징점을 추출합니다
def clicked_object(frame, x, y, sam_mask=None):
    height, width = frame.shape[:2]
    path = MODEL.with_name("interactive_segmentation.task")
    rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
    image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
    options = vision.InteractiveSegmenterOptions(BaseOptions(model_asset_path=str(path)))
    stroke = vision.InteractiveSegmenterStroke(
        brush_mode=vision.InteractiveSegmenterBrushMode.POSITIVE,
        points=[vision.InteractiveSegmenterStrokePoint(x, y)],
        is_completed=True,
    )
    click_x, click_y = min(width - 1, int(x * width)), min(height - 1, int(y * height))
    candidates = [np.uint8(sam_mask)] if sam_mask is not None else []

    # 클릭을 포함하는 연결 영역의 크기를 검사합니다
    def clicked_component(mask):
        _, components, stats, _ = cv2.connectedComponentsWithStats(mask)
        label = components[click_y, click_x]
        if label and 40 <= stats[label, cv2.CC_STAT_AREA] < width * height * 0.75:
            return components, label, stats[label]
        return None

    match = next((match for mask in candidates if (match := clicked_component(mask))), None)
    if match is None:
        try:
            with vision.InteractiveSegmenter.create_from_options(options) as segmenter:
                segmenter.set_image(image)
                output = np.squeeze(segmenter.segment([stroke]).numpy_view().copy())
            if output.ndim == 2:
                for threshold in (0.5, 0.35):
                    candidates.append(cv2.resize(np.uint8(output > threshold), (width, height),
                                                 interpolation=cv2.INTER_NEAREST))
        except (cv2.error, RuntimeError, ValueError):
            pass
        match = next((match for mask in candidates if (match := clicked_component(mask))), None)
    if match is None:
        # Recover a click-connected region when the model misses a simple surface.
        lab = cv2.cvtColor(frame, cv2.COLOR_BGR2LAB).astype(np.float32)
        distance = np.linalg.norm(lab - lab[click_y, click_x], axis=2)
        match = next((match for threshold in (24, 16, 10)
                      if (match := clicked_component(np.uint8(distance <= threshold)))), None)
    if match is None:
        return [], [], []
    components, label, (_, _, object_width, object_height, _) = match
    mask = np.uint8(components == label) * 255
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    contour = max(contours, key=cv2.contourArea)
    polygon = cv2.approxPolyDP(contour, max(1.2, cv2.arcLength(contour, True) * 0.003), True)
    outline = (polygon.reshape(-1, 2) / [width, height]).tolist()
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    points, edges = feature_graph(feature_points(gray, mask, min(object_width, object_height)), width, height)
    return points or [[x, y, 1]], edges, outline


# 선택 구간의 프레임을 추적에 적합한 크기로 수집합니다
def collect_gray(path, start, end, anchor, color=False):
    capture = cv2.VideoCapture(str(path))
    frames = []
    try:
        fps = capture.get(cv2.CAP_PROP_FPS)
        if not capture.isOpened() or not 0 < fps <= 240:
            return frames
        first = math.ceil(start * fps - 1e-8)
        stop = math.ceil(end * fps - 1e-8)
        if first and not capture.set(cv2.CAP_PROP_POS_FRAMES, first):
            return frames
        stride = max(1, round(fps / 24))
        for index in range(first, stop):
            ok, frame = capture.read()
            if not ok:
                break
            if (index - first) % stride and index != round(anchor * fps):
                continue
            height, width = frame.shape[:2]
            scale = min(1, 640 / max(width, height))
            size = max(1, round(width * scale)), max(1, round(height * scale))
            resized = cv2.resize(frame, size, interpolation=cv2.INTER_AREA)
            frames.append((index / fps, resized if color else cv2.cvtColor(resized, cv2.COLOR_BGR2GRAY)))
    finally:
        capture.release()
    return frames


# 물체의 기준 프레임에서 ORB 특징을 저장합니다
def object_reference(gray, pixels, region):
    height, width = gray.shape
    if region is None and not len(pixels):
        return None, (), None
    if region is None:
        low, high = pixels.min(axis=0) - 16, pixels.max(axis=0) + 16
    else:
        low, high = np.asarray(region).reshape(2, 2) * [width, height]
    x0, y0 = np.maximum(0, low.astype(int))
    x1, y1 = np.minimum([width, height], np.ceil(high).astype(int))
    mask = np.zeros_like(gray)
    mask[y0:y1, x0:x1] = 255
    orb = cv2.ORB_create(nfeatures=600, edgeThreshold=10, fastThreshold=10)
    keys, descriptors = orb.detectAndCompute(gray, mask)
    return orb, keys, descriptors


# 기준 특징을 현재 프레임과 비교해 물체의 변환을 추정합니다
def register_object(gray, reference, initial, predicted, radius):
    orb, keys, descriptors = reference
    if descriptors is None or len(keys) < 6:
        return None
    current_keys, current = orb.detectAndCompute(gray, None)
    if current is None or len(current_keys) < 6:
        return None
    pairs = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(descriptors, current, k=2)
    matches = [pair[0] for pair in pairs if len(pair) == 2 and pair[0].distance < 0.75 * pair[1].distance]
    if len(matches) < 6:
        return None
    source = np.float32([keys[m.queryIdx].pt for m in matches])
    target = np.float32([current_keys[m.trainIdx].pt for m in matches])
    transform, inliers = cv2.estimateAffinePartial2D(source, target, method=cv2.RANSAC)
    if transform is None or inliers.sum() < max(6, len(matches) * 0.5):
        return None
    scale = np.linalg.norm(transform[:, 0])
    if not 0.45 <= scale <= 2.2:
        return None
    projected = initial @ transform[:, :2].T + transform[:, 2]
    if np.linalg.norm(np.median(projected - predicted, axis=0)) > radius:
        return None
    return projected


# 기준 이미지의 작은 패치를 대조해 놓친 점을 다시 찾습니다
def recover_texture(anchor, current, seed, prediction):
    height, width = anchor.shape
    x, y = np.rint(seed).astype(int)
    if not (9 <= x < width - 9 and 9 <= y < height - 9):
        return None
    template = anchor[y-9:y+10, x-9:x+10]
    if template.std() < 8:
        return None
    px, py = np.rint(prediction).astype(int)
    left, top = max(0, px - 36), max(0, py - 36)
    search = current[top:min(height, py + 37), left:min(width, px + 37)]
    if min(search.shape) < 19:
        return None
    scores = cv2.matchTemplate(search, template, cv2.TM_CCOEFF_NORMED)
    _, best, _, (mx, my) = cv2.minMaxLoc(scores)
    scores[max(0, my-4):my+5, max(0, mx-4):mx+5] = -1
    if best >= 0.83 and best - scores.max() >= 0.06:
        return np.array([left + mx + 9, top + my + 9])
    return None


def motion_predictions(times, positions, valid, reverse):
    """Constant velocity Kalman extrapolation from each side of a gap."""
    predicted = np.full_like(positions, np.nan)
    age = np.full(len(times), np.inf)
    state = None
    for i in (reversed(range(len(times))) if reverse else range(len(times))):
        if state is not None:
            dt = abs(times[i] - previous)
            transition = np.array([[1., dt], [0., 1.]])
            state = transition @ state
            covariance = transition @ covariance @ transition.T + np.diag([2., 900. * dt])
            predicted[i] = state[0]
            age[i] = abs(times[i] - last)
        if valid[i]:
            if state is None or age[i] > 0.45:
                state = np.stack([positions[i], np.zeros(2)])
                covariance = np.diag([4., 10000.])
            else:
                gain = covariance[:, 0] / (covariance[0, 0] + 5.)
                state += gain[:, None] * (positions[i] - state[0])
                covariance -= np.outer(gain, covariance[0])
            last = times[i]
        previous = times[i]
    return predicted, age


# 동물 관절의 누락 구간을 복원하고 상태를 분류합니다
def restore_animal(frames, result, masks, size, key, edits, states):
    times = np.asarray([t for t, _ in frames])
    data = np.asarray([row if row is not None else np.zeros((17, 3)) for row in result])
    xy = data[:, :, :2] * size
    valid = data[:, :, 2] >= 0.8
    valid[key] = data[key, :, 2] >= 0.2
    labels = np.where(valid, "observed", "review").astype(object)
    allowed = {}
    for i, mask in masks.items():
        if mask.shape == frames[i][1].shape[:2] and 40 <= mask.sum() < mask.size * 0.75:
            allowed[i] = cv2.dilate(mask.astype(np.uint8), np.ones((13, 13), np.uint8))
            if i != key:
                x, y = np.clip(xy[i], 0, size - 1).astype(int).T
                valid[i] &= allowed[i][y, x].astype(bool)
    labels[~valid] = "review"
    for joint in range(17):
        good = valid[:, joint]
        forward, before = motion_predictions(times, xy[:, joint], good, False)
        backward, after = motion_predictions(times, xy[:, joint], good, True)
        for i in np.flatnonzero(~good):
            if before[i] + after[i] <= 0.45:
                weight = before[i] / (before[i] + after[i])
                xy[i, joint] = forward[i] * (1 - weight) + backward[i] * weight
                labels[i, joint] = "restored"
            elif min(before[i], after[i]) <= 0.18:
                xy[i, joint] = forward[i] if before[i] < after[i] else backward[i]
                labels[i, joint] = "predicted"

    # Estimate projected bone lengths only from jointly observed endpoints.
    bones = []
    for a, b in ANIMAL_EDGES:
        measured = valid[:, a] & valid[:, b]
        if measured.sum() >= 3:
            length = np.median(np.linalg.norm(xy[measured, a] - xy[measured, b], axis=1))
            if length > 2:
                bones.append((a, b, length))
    for i, row in enumerate(xy):
        # Iterative distance constraints keep detected endpoints fixed.
        for _ in range(3):
            for a, b, length in bones:
                if valid[i, a] and valid[i, b]:
                    continue
                if "review" in (labels[i, a], labels[i, b]):
                    continue
                delta = row[b] - row[a]
                distance = np.linalg.norm(delta)
                if distance < 0.01:
                    continue
                correction = delta * (1 - np.clip(distance, length * 0.65, length * 1.25) / distance)
                share = 1 if valid[i, a] or valid[i, b] else 0.5
                for j, sign in ((a, 1), (b, -1)):
                    if not valid[i, j] and np.linalg.norm(correction) > 0.1:
                        row[j] += sign * correction * share
                        labels[i, j] = "restored"
        inside = (row >= 0).all(axis=1) & (row < size).all(axis=1)
        if i in allowed and i != key:
            x, y = np.clip(row, 0, size - 1).astype(int).T
            inside &= allowed[i][y, x].astype(bool)
        labels[i, ~inside] = "review"
        data[i, :, 2] = np.select([labels[i] == "observed", labels[i] == "restored",
                                   labels[i] == "predicted"], [1., 0.65, 0.55], default=0.)
    for joint in edits:
        labels[key, joint] = "manual"
    data[:, :, :2] = xy / size
    if states is not None:
        states.extend(labels.tolist())
    return data.tolist()


# 기준점에서 양방향으로 움직임을 추적합니다
def track_points(frames, anchor_time, points, edits, region=None, masks=None, animal=False, states=None):
    key = min(range(len(frames)), key=lambda index: abs(frames[index][0] - anchor_time))
    anchor = frames[key][1]
    height, width = anchor.shape[:2]
    size = np.array([width, height])
    masks = masks or {}
    initial = np.asarray(points, dtype=np.float32).copy()
    for joint, location in edits.items():
        initial[joint] = [*location, 1]
    seeds = initial[:, :2] * size
    enabled = (initial[:, 2] >= 0.2) & np.isfinite(seeds).all(axis=1)
    anchor_gray = cv2.cvtColor(anchor, cv2.COLOR_BGR2GRAY) if anchor.ndim == 3 else anchor
    reference = None if animal else object_reference(anchor_gray, seeds[enabled], region)
    bounds = np.asarray(region).reshape(2, 2) * size if region is not None else None
    result = [None] * len(frames)
    result[key] = initial.tolist()
    lk = dict(winSize=(25, 25), maxLevel=4)
    for direction in (-1, 1):
        enabled = (initial[:, 2] >= 0.2) & np.isfinite(seeds).all(axis=1)
        pixels = seeds.copy()
        confidence = initial[:, 2].copy()
        missed = np.zeros(len(initial), dtype=int)
        box = bounds.copy() if bounds is not None else None
        previous = anchor_gray
        displacement = np.zeros(2)
        pending_pose = np.zeros_like(seeds)
        pending_hits = np.zeros(len(initial), dtype=int)
        sam_box_index = None
        for index in range(key + direction, len(frames) if direction > 0 else -1, direction):
            frame = frames[index][1]
            if frame.shape != anchor.shape:
                break
            current = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY) if frame.ndim == 3 else frame
            observed = np.zeros(len(initial), dtype=bool)
            estimates = pixels + displacement
            active = np.flatnonzero(enabled & (missed == 0))
            if len(active):
                source = pixels[active].astype(np.float32).reshape(-1, 1, 2)
                target, found, _ = cv2.calcOpticalFlowPyrLK(previous, current, source, None, **lk)
                if target is not None and found is not None:
                    good = (found.ravel() == 1) & np.isfinite(target.reshape(-1, 2)).all(axis=1)
                    if good.any():
                        target, source, active = target[good], source[good], active[good]
                        back, status, _ = cv2.calcOpticalFlowPyrLK(current, previous, target, None, **lk)
                        if back is not None and status is not None:
                            valid = (status.ravel() == 1) & (np.linalg.norm((back - source).reshape(-1, 2), axis=1) < 2)
                            observed[active[valid]] = True
                            estimates[active[valid]] = target[valid, 0]
            step = abs(index - key)
            if observed.any():
                displacement = np.median(estimates[observed] - pixels[observed], axis=0)
                estimates[~observed] = pixels[~observed] + displacement
            else:
                displacement *= 0.7
            if box is not None:
                box += displacement
            mask = masks.get(index)
            if mask is not None and mask.shape == current.shape:
                mask_area = np.count_nonzero(mask)
                if 40 <= mask_area < mask.size * 0.75:
                    if animal:
                        x, y, w, h = cv2.boundingRect(mask.astype(np.uint8))
                        box = np.float32([[x, y], [x + w, y + h]])
                        sam_box_index = index
                    else:
                        mask = cv2.dilate(mask.astype(np.uint8), np.ones((7, 7), dtype=np.uint8))
                else:
                    mask = None
            if animal and box is not None and (mask is not None or step % 4 == 0 or observed.sum() < 4):
                search = np.clip(box / size, 0, 1)
                if np.all((search[1] - search[0]) * size >= 12):
                    pose, _ = animal_pose(frame, search.ravel())
                    detected = np.asarray(pose)
                    locations = detected[:, :2] * size
                    span = max(20, np.max(box[1] - box[0]))
                    # Resolve left/right exchanges only when flow supports both limbs.
                    for left, right in (([5, 6, 7], [8, 9, 10]), ([11, 12, 13], [14, 15, 16])):
                        if not observed[left + right].all():
                            continue
                        normal = np.linalg.norm(locations[left + right] - estimates[left + right], axis=1).sum()
                        swapped = np.linalg.norm(locations[right + left] - estimates[left + right], axis=1).sum()
                        if swapped + 0.15 * span < normal * 0.7:
                            locations[left + right] = locations[right + left]
                            detected[left + right] = detected[right + left]
                    within = ((locations >= box[0] - 0.12 * span) &
                              (locations <= box[1] + 0.12 * span)).all(axis=1)
                    strong = (detected[:, 2] >= 0.35) & within
                    consistent = strong & (np.linalg.norm(locations - estimates, axis=1) < 0.45 * span)
                    stable = np.linalg.norm(locations - pending_pose, axis=1) < 0.25 * span
                    pending_hits = np.where(strong, np.where(stable, pending_hits + 1, 1), 0)
                    pending_pose[strong] = locations[strong]
                    recent_sam = sam_box_index is not None and abs(index - sam_box_index) <= 3
                    reliable_box = recent_sam or consistent.sum() >= 4
                    recovered = strong & ~observed & (pending_hits >= 2)
                    if not reliable_box:
                        recovered &= consistent
                    accepted = (observed & consistent) | recovered
                    estimates[accepted] = locations[accepted]
                    observed |= accepted
                    enabled[accepted] = True
                    if not recent_sam and consistent.sum() >= 4:
                        center = (locations[consistent].min(axis=0) + locations[consistent].max(axis=0)) / 2
                        box += (center - box.mean(axis=0)) * 0.25
            if not animal and (step % 5 == 0 or observed.sum() < 2):
                radius = max(24, np.ptp(seeds, axis=0).max() * 0.55)
                projected = register_object(current, reference, seeds, estimates, radius)
                if projected is not None:
                    estimates = projected
                    observed = enabled.copy()
                else:
                    for joint in np.flatnonzero(enabled & ~observed & (missed < 16)):
                        recovered = recover_texture(anchor_gray, current, seeds[joint], estimates[joint])
                        if recovered is not None:
                            estimates[joint] = recovered
                            observed[joint] = True
            inside = np.isfinite(estimates).all(axis=1) & (estimates >= 0).all(axis=1) & (estimates < size).all(axis=1)
            if not animal and mask is not None:
                valid_indices = np.flatnonzero(inside)
                x, y = estimates[valid_indices].astype(int).T
                inside[valid_indices] &= mask[y, x] != 0
            observed &= inside
            missed = np.where(observed, 0, missed + 1)
            bridged = enabled & inside & (missed <= 4) & observed.any()
            pixels[inside] = estimates[inside]
            confidence[:] = np.where(observed, 1, np.where(bridged, 0.55, 0))
            result[index] = np.column_stack((pixels / size, confidence)).tolist()
            previous = current
    if animal:
        return restore_animal(frames, result, masks, size, key, edits, states)
    return result
