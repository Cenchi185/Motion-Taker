"""Repair short 2D arm collisions using the same joint on either side of the gap."""

from bisect import bisect_left

import numpy as np


ARM_IDS = ((13, 15, 17, 19, 21), (14, 16, 18, 20, 22))
MAX_BRIDGE_SECONDS = 0.28
MIN_CONFIDENCE = 0.5


# 팔 관절 좌표를 보정에 사용할 수 있는지 확인합니다
def is_reliable(point):
    return point[-1] >= MIN_CONFIDENCE and np.isfinite(point).all()


# 팔이 겹쳐 추적이 불안정한 구간의 좌표를 보정합니다
def repair_arm_overlaps(world_samples, image_samples, aspect):
    if not aspect or len(image_samples) < 3:
        return 0
    times = np.asarray([time for time, _ in image_samples])
    image = np.zeros((len(times), 33, 3))
    world = np.zeros((len(times), 33, 4))
    for frame, ((_, points), (_, joints)) in enumerate(zip(image_samples, world_samples)):
        if points and joints:
            image[frame] = points
            world[frame] = joints
    pixels = image[:, :, :2] * [aspect, 1]
    torso_ids = (11, 12, 23, 24)
    torso_sizes = [
        np.linalg.norm(frame[[11, 12]].mean(axis=0) - frame[[23, 24]].mean(axis=0))
        for frame, points in zip(pixels, image)
        if all(is_reliable(points[index]) for index in torso_ids)
    ]
    if not torso_sizes:
        return 0
    torso = float(np.median(torso_sizes))
    if torso < 0.02:
        return 0

    repaired = set()
    for side, (elbow, wrist, *fingers) in enumerate(ARM_IDS):
        other_elbow, other_wrist, *_ = ARM_IDS[1 - side]
        for joint, opposite in ((elbow, other_elbow), (wrist, other_wrist)):
            conflict = np.zeros(len(times), dtype=bool)
            for index, frame in enumerate(image):
                if not all(is_reliable(frame[value]) for value in (joint, opposite)):
                    continue
                xy = pixels[index]
                distance = np.linalg.norm(xy[joint] - xy[opposite])
                conflict[index] = distance < 0.27 * torso

            clear = [
                index for index in range(len(times))
                if not conflict[index] and is_reliable(image[index, joint]) and is_reliable(world[index, joint])
            ]
            for index in np.flatnonzero(conflict):
                at = bisect_left(clear, index)
                if at == 0 or at == len(clear):
                    continue
                left, right = clear[at - 1], clear[at]
                duration = times[right] - times[left]
                if duration > MAX_BRIDGE_SECONDS or duration <= 0:
                    continue
                mix = (times[index] - times[left]) / duration
                a, b = pixels[left, joint], pixels[right, joint]
                expected = a + mix * (b - a)
                allowance = 0.13 * torso + 0.45 * np.linalg.norm(b - a)
                actual = pixels[index, joint]
                if np.linalg.norm(actual - expected) <= allowance:
                    continue
                if np.linalg.norm(actual - pixels[index, opposite]) >= np.linalg.norm(expected - pixels[index, opposite]):
                    continue
                # The opposite limb explains the jump better than the same limb's nearby frames.
                affected = (joint, *fingers) if joint == wrist else (joint,)
                for value in affected:
                    if not all(is_reliable(array[frame, value])
                               for array in (image, world) for frame in (left, right)):
                        continue
                    for original, samples in ((image, image_samples), (world, world_samples)):
                        start, end = original[left, value], original[right, value]
                        corrected = start + mix * (end - start)
                        corrected[-1] = min(0.72, start[-1], end[-1])
                        samples[index][1][value] = corrected.tolist()
                repaired.add(index)
    return len(repaired)
