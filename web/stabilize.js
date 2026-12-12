import * as THREE from 'three';

const confidence = 0.5;
const maxGap = 0.25;
const windowSeconds = 0.085;
// 표시할 수 있는 관절인지 확인합니다
const visible = point => point.length === 4 && point.every(Number.isFinite) && point[3] >= confidence;
// 관절에서 공간 좌표를 꺼냅니다
const xyz = point => new THREE.Vector3(...point.slice(0, 3));

// 관절 위치의 시간축 흔들림과 짧은 누락을 완화합니다
export function stabilizePose(samples) {
  const frames = samples.map(([time, points]) => [
    time,
    Array.from({length: 33}, (_, index) => {
      const point = points[index] ?? [];
      return visible(point) ? [...point] : [0, 0, 0, 0];
    }),
  ]);
  const stable = frames.map(([time, points]) => [time, points.map(point => [...point])]);
  for (let joint = 0; joint < 33; joint++) {
    // Remove isolated jumps whose neighboring observations agree on a much smaller movement.
    for (let index = 1; index < frames.length - 1; index++) {
      const [t0, before] = frames[index - 1];
      const [t, current] = frames[index];
      const [t1, after] = frames[index + 1];
      const values = [before[joint], current[joint], after[joint]];
      if (t1 - t0 > 0.15 || !values.every(visible)) continue;
      const [a, b, c] = values.map(xyz);
      const expected = a.clone().lerp(c, (t - t0) / (t1 - t0));
      const threshold = Math.max(0.10, 1.7 * a.distanceTo(c));
      if (b.distanceTo(expected) > threshold && Math.min(b.distanceTo(a), b.distanceTo(c)) > 0.08) {
        stable[index][1][joint] = [0, 0, 0, 0];
      }
    }

    let previous = -1;
    for (let index = 0; index < stable.length; index++) {
      const [time, points] = stable[index];
      if (!visible(points[joint])) continue;
      if (previous >= 0 && index - previous > 1 && time - stable[previous][0] <= maxGap + 1e-6) {
        const [start, from] = stable[previous];
        const a = xyz(from[joint]);
        const b = xyz(points[joint]);
        for (let gap = previous + 1; gap < index; gap++) {
          const fraction = (stable[gap][0] - start) / (time - start);
          stable[gap][1][joint] = [...a.clone().lerp(b, fraction).toArray(), confidence];
        }
      }
      previous = index;
    }
  }

  // Centered smoothing preserves timing. Never average across an unresolved gap.
  return stable.map(([time, points], index) => [time, points.map((point, joint) => {
    if (!visible(point)) return point;
    const sum = xyz(point).multiplyScalar(point[3]);
    let weight = point[3];
    for (const step of [-1, 1]) {
      for (let neighbor = index + step; neighbor >= 0 && neighbor < stable.length; neighbor += step) {
        const [otherTime, otherPoints] = stable[neighbor];
        const distance = Math.abs(time - otherTime);
        if (distance >= windowSeconds || !visible(otherPoints[joint])) break;
        const amount = (1 - distance / windowSeconds) * otherPoints[joint][3];
        sum.addScaledVector(xyz(otherPoints[joint]), amount);
        weight += amount;
      }
    }
    return [...sum.divideScalar(weight).toArray(), point[3]];
  })]);
}
