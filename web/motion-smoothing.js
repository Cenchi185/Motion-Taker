import { Quaternion } from 'three';

// 회전 키프레임의 급격한 흔들림을 완화합니다
export function smoothRotationTracks(tracks) {
  for (const track of tracks) {
    if (track.getValueSize() !== 4 || track.times.length < 3) continue;
    const source = track.values.slice();
    const left = new Quaternion(), middle = new Quaternion(), right = new Quaternion();
    const estimate = new Quaternion();
    for (let index = 1; index < track.times.length - 1; index++) {
      const previousTime = track.times[index - 1], time = track.times[index], nextTime = track.times[index + 1];
      const span = nextTime - previousTime;
      if (span <= 0 || span > 0.2) continue;
      left.fromArray(source, (index - 1) * 4);
      middle.fromArray(source, index * 4);
      right.fromArray(source, (index + 1) * 4);
      estimate.copy(left).slerp(right, (time - previousTime) / span);
      const travel = left.angleTo(right);
      const deviation = middle.angleTo(estimate);
      // Give brief reversals more correction than fast motion with consistent direction.
      const spike = Math.min(1, Math.max(0, (deviation - travel * 0.35 - 0.04) / 0.22));
      const slow = 1 - Math.min(1, travel / 0.55);
      const strength = Math.min(0.82, 0.13 + slow * 0.25 + spike * 0.48);
      middle.slerp(estimate, strength).normalize().toArray(track.values, index * 4);
    }
  }
}
