import * as THREE from 'three';
import { stabilizePose } from './stabilize.js';

export const jointNames = new Map([
  [0,'코'], [11,'왼쪽 어깨'], [12,'오른쪽 어깨'], [13,'왼쪽 팔꿈치'], [14,'오른쪽 팔꿈치'],
  [15,'왼쪽 손목'], [16,'오른쪽 손목'], [23,'왼쪽 엉덩관절'], [24,'오른쪽 엉덩관절'],
  [25,'왼쪽 무릎'], [26,'오른쪽 무릎'], [27,'왼쪽 발목'], [28,'오른쪽 발목'],
  [29,'왼쪽 뒤꿈치'], [30,'오른쪽 뒤꿈치'], [31,'왼쪽 발끝'], [32,'오른쪽 발끝'],
]);

const definitions = [
  ['leftUpper','leftLower',11,13], ['leftLower','leftHand',13,15],
  ['rightUpper','rightLower',12,14], ['rightLower','rightHand',14,16],
  ['leftThigh','leftShin',23,25], ['leftShin','leftFoot',25,27], ['leftFoot','leftToe',27,31],
  ['rightThigh','rightShin',24,26], ['rightShin','rightFoot',26,28], ['rightFoot','rightToe',28,32],
];
export const jointLines = [[11,12],[11,23],[12,24],[23,24],
  ...definitions.map(([, , start, end]) => [start,end]), [27,29],[28,30],[29,31],[30,32]];
// 뼈의 월드 위치를 구합니다
const position = bone => bone.getWorldPosition(new THREE.Vector3());
// 뼈의 월드 회전을 구합니다
const rotation = bone => bone.getWorldQuaternion(new THREE.Quaternion());
// 두 점 사이의 단위 방향을 계산합니다
const normalizedDirection = (a, b) => b.clone().sub(a).normalize();

// 몸통 관절에 맞춘 기준 좌표축을 계산합니다
function bodyBasis(right, left, up) {
  const x = normalizedDirection(right, left);
  const z = x.clone().cross(up).normalize();
  if (z.lengthSq() < 0.5) return null;
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, z.clone().cross(x), z));
}

// 선택한 관절에 대응하는 뼈의 부분 애니메이션 클립을 만듭니다
export function makePartialClip(rig, map, data, selected) {
  rig.updateMatrixWorld(true);
  // 필요한 관절이 모두 준비됐는지 확인합니다
  const ready = ids => ids.every(index => selected.has(index));
  const known = ['leftThigh', 'rightThigh', 'leftUpper', 'rightUpper', 'hips', 'chest'].every(role => map[role]);
  const entries = [];
  if (known && ready([11, 12, 23, 24])) {
    const lh = position(map.leftThigh), rh = position(map.rightThigh);
    const ls = position(map.leftUpper), rs = position(map.rightUpper);
    const up = ls.clone().lerp(rs, 0.5).sub(lh.clone().lerp(rh, 0.5));
    for (const [role, right, left] of [['hips',rh,lh], ['chest',rs,ls]]) {
      const basis = bodyBasis(right, left, up);
      if (basis) entries.push({bone: map[role], offset: basis.invert().multiply(rotation(map[role])), role});
    }
  }
  for (const [role, next, from, to] of definitions) {
    const bone = map[role], child = map[next];
    if (!bone || !child || !ready([from, to])) continue;
    const axis = normalizedDirection(position(bone), position(child));
    if (axis.lengthSq()) entries.push({bone, axis: axis.applyQuaternion(rotation(bone).invert()), from, to});
  }
  if (!entries.length) throw new Error('캐릭터에 적용할 연결 구간이 없어요. 어깨와 팔꿈치처럼 이어진 관절을 선택해 주세요.');

  for (const entry of entries) {
    entry.rest = entry.bone.quaternion.clone();
    entry.values = [];
    entry.times = [];
    entry.observed = 0;
  }
  try {
    for (const [time, points] of stabilizePose(data.samples)) {
      const joints = points.map(point => new THREE.Vector3(...point.slice(0, 3)));
      const up = joints[11].clone().lerp(joints[12], 0.5).sub(joints[23].clone().lerp(joints[24], 0.5));
      for (const entry of entries) {
        const {bone, rest, offset, role, from, to} = entry;
        const needed = role ? [11,12,23,24] : [from,to];
        const valid = needed.every(index => points[index][3] >= 0.5);
        let local = null;
        if (valid && role) {
          const basis = role === 'hips' ? bodyBasis(joints[24], joints[23], up) : bodyBasis(joints[12], joints[11], up);
          if (basis) local = rotation(bone.parent).invert().multiply(basis).multiply(offset);
        } else if (valid) {
          const target = normalizedDirection(joints[from], joints[to]);
          if (target.lengthSq()) {
            target.applyQuaternion(rotation(bone.parent).invert());
            local = new THREE.Quaternion().setFromUnitVectors(entry.axis.clone().applyQuaternion(rest), target)
              .multiply(rest);
          }
        }
        const last = entry.previous;
        if (local) {
          entry.observed++;
          if (last) {
            const angle = last.angleTo(local);
            const limit = (time - entry.times.at(-1)) * 12;
            if (angle > limit) local = last.clone().slerp(local, limit / angle);
            if (last.dot(local) < 0) local.set(-local.x, -local.y, -local.z, -local.w);
          }
        } else {
          local = last ?? rest;
        }
        bone.quaternion.copy(local);
        bone.updateWorldMatrix(false, true);
        entry.previous = local;
        entry.times.push(time);
        entry.values.push(...local.toArray());
      }
    }
  } finally {
    entries.forEach(({bone, rest}) => bone.quaternion.copy(rest));
    rig.updateMatrixWorld(true);
  }
  const tracks = entries.filter(entry => entry.observed >= 2).map(entry =>
    new THREE.QuaternionKeyframeTrack(entry.bone.uuid + '.quaternion', entry.times, entry.values));
  if (!tracks.length) throw new Error('선택한 관절이 충분히 보이는 구간이 없어요.');
  return new THREE.AnimationClip('사용자 지정 관절 모션', data.duration, tracks);
}
