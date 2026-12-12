import * as THREE from 'three';

const torso = [11, 12, 23, 24];
const gapLimit = 0.25;
// 뼈의 월드 위치를 구합니다
const position = bone => bone.getWorldPosition(new THREE.Vector3());

// 유효한 높이 값의 중앙값을 구합니다
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// 높이 계산에 쓸 관절이 충분히 검출됐는지 확인합니다
function reliable(points, ids) {
  return ids.every(id => points[id]?.[2] >= 0.5 && points[id].every(Number.isFinite));
}

// 높이 데이터의 짧은 공백을 보완합니다
function fillHeights(frames) {
  const valid = frames.flatMap(({height}, index) => height === null ? [] : [index]);
  if (valid.length < 2) return null;
  let next = 0, previous = null;
  return frames.map(({time, height}, index) => {
    if (height !== null) {
      previous = index;
      next++;
      return height;
    }
    const right = frames[valid[next]], left = frames[previous];
    if (left && right && right.time - left.time <= gapLimit) {
      return THREE.MathUtils.lerp(left.height, right.height, (time - left.time) / (right.time - left.time));
    }
    return left?.height ?? right.height;
  });
}

// 원본의 높이 변화를 캐릭터 루트 이동 트랙에 적용합니다
export function addVerticalMotion(rig, map, imageSamples, aspect, clip) {
  if (!imageSamples?.length || !(aspect > 0)) return null;
  const torsoMeasurements = [];
  const frames = imageSamples.map(([time, points]) => {
    if (!reliable(points, [23, 24])) return {time, height: null};
    const height = (points[23][1] + points[24][1]) / 2;
    if (reliable(points, torso)) {
      const hipX = (points[23][0] + points[24][0]) / 2;
      const shoulderX = (points[11][0] + points[12][0]) / 2;
      const shoulderY = (points[11][1] + points[12][1]) / 2;
      const size = Math.hypot((shoulderX - hipX) * aspect, shoulderY - height);
      if (size > 0.015) torsoMeasurements.push(size);
    }
    return {time, height};
  });
  const heights = fillHeights(frames);
  if (!heights || !torsoMeasurements.length) return null;

  rig.updateMatrixWorld(true);
  const hips = map.hips;
  const modelHipMiddle = position(map.leftThigh).lerp(position(map.rightThigh), 0.5);
  const modelShoulderMiddle = position(map.leftUpper).lerp(position(map.rightUpper), 0.5);
  const scale = modelHipMiddle.distanceTo(modelShoulderMiddle) / median(torsoMeasurements);
  if (!Number.isFinite(scale) || scale <= 0) return null;

  // Convert a world-space upward displacement to the rig parent's local axes.
  const inverseParent = hips.parent.matrixWorld.clone().invert();
  const localUp = new THREE.Vector3(0, 1, 0).applyMatrix4(inverseParent)
    .sub(new THREE.Vector3().applyMatrix4(inverseParent));
  const origin = hips.position.clone();
  const trend = heights.map((height, index) => {
    let value = height, weights = 1;
    const time = frames[index].time;
    for (const step of [-1, 1]) {
      for (let i = index + step; i >= 0 && i < heights.length; i += step) {
        const weight = 1 - Math.abs(frames[i].time - time) / 0.08;
        if (weight <= 0) break;
        value += heights[i] * weight;
        weights += weight;
      }
    }
    return value / weights;
  });
  const baseline = trend[0];
  const offsets = trend.map(height => (baseline - height) * scale);
  const values = offsets.flatMap(offset => origin.clone().addScaledVector(localUp, offset).toArray());
  clip.tracks.push(new THREE.VectorKeyframeTrack(hips.uuid + '.position', frames.map(frame => frame.time), values));
  return {span: Math.max(...offsets) - Math.min(...offsets)};
}
