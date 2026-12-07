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


@lru_cache(maxsize=1)
def animal_net():
    return cv2.dnn.readNetFromONNX(str(MODEL))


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


def feature_points(gray, mask, minimum_size):
    corners = cv2.goodFeaturesToTrack(
        gray, maxCorners=12, qualityLevel=0.025, minDistance=max(6, minimum_size / 9),
        mask=mask, blockSize=5,
    )
    return corners.reshape(-1, 2) if corners is not None else np.empty((0, 2))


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


def object_features(frame, region):
    height, width = frame.shape[:2]
    x0, y0, x1, y1 = np.rint(np.asarray(region) * [width, height, width, height]).astype(int)
    gray = cv2.cvtColor(frame[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY)
    return feature_graph(feature_points(gray, None, min(gray.shape)) + [x0, y0], width, height)


def clicked_object(frame, x, y):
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
    with vision.InteractiveSegmenter.create_from_options(options) as segmenter:
        segmenter.set_image(image)
        output = segmenter.segment([stroke]).numpy_view().copy()
    mask = np.squeeze(output)
    if mask.ndim != 2:
        return [], [], []
    mask = cv2.resize((mask > 0.5).astype(np.uint8), (width, height), interpolation=cv2.INTER_NEAREST)
    _, components, stats, _ = cv2.connectedComponentsWithStats(mask)
    click_x, click_y = min(width - 1, int(x * width)), min(height - 1, int(y * height))
    label = components[click_y, click_x]
    if label == 0:
        return [], [], []
    left, top, object_width, object_height, area = stats[label]
    if area < 40 or area > width * height * 0.88:
        return [], [], []
    mask = np.uint8(components == label) * 255
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    contour = max(contours, key=cv2.contourArea)
    polygon = cv2.approxPolyDP(contour, max(1.2, cv2.arcLength(contour, True) * 0.003), True)
    outline = (polygon.reshape(-1, 2) / [width, height]).tolist()
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    points, edges = feature_graph(feature_points(gray, mask, min(object_width, object_height)), width, height)
    return points, edges, outline


def collect_gray(path, start, end, anchor):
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
            scale = min(1, 512 / max(width, height))
            size = max(1, round(width * scale)), max(1, round(height * scale))
            gray = cv2.cvtColor(cv2.resize(frame, size, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
            frames.append((index / fps, gray))
    finally:
        capture.release()
    return frames


def track_points(frames, anchor_time, points, edits):
    key = min(range(len(frames)), key=lambda index: abs(frames[index][0] - anchor_time))
    height, width = frames[key][1].shape
    initial = np.asarray(points, dtype=np.float32).copy()
    for joint, location in edits.items():
        initial[joint] = [*location, 1]
    result = [None] * len(frames)
    result[key] = initial.tolist()
    lk_options = {"winSize": (21, 21), "maxLevel": 3,
                  "criteria": (cv2.TERM_CRITERIA_COUNT | cv2.TERM_CRITERIA_EPS, 25, 0.02)}
    for direction in [-1, 1]:
        active = np.flatnonzero(initial[:, 2] >= 0.2)
        pixels = initial[:, :2] * [width, height]
        for index in range(key + direction, len(frames) if direction == 1 else -1, direction):
            if not len(active):
                break
            previous, current = frames[index - direction][1], frames[index][1]
            if previous.shape != current.shape:
                break
            source = pixels[active].astype(np.float32).reshape(-1, 1, 2)
            target, found, _ = cv2.calcOpticalFlowPyrLK(previous, current, source, None, **lk_options)
            if target is None or found is None or not np.isfinite(target).all():
                break
            back, reversed_found, _ = cv2.calcOpticalFlowPyrLK(current, previous, target, None, **lk_options)
            if back is None or reversed_found is None:
                break
            coordinates = target.reshape(-1, 2)
            error = np.linalg.norm((back - source).reshape(-1, 2), axis=1)
            visible = ((found.ravel() == 1) & (reversed_found.ravel() == 1) & (error < 1.6) &
                       (coordinates >= 0).all(axis=1) & (coordinates < [width, height]).all(axis=1))
            active = active[visible]
            pixels[active] = coordinates[visible]
            if len(active):
                output = np.zeros((len(initial), 3))
                output[active, :2] = pixels[active] / [width, height]
                output[active, 2] = 1
                result[index] = output.tolist()
    return result
