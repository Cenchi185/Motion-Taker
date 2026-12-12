import * as THREE from 'three';

const fingers = [
  [['thumb'], [1, 2, 3, 4]],
  [['index'], [5, 6, 7, 8]],
  [['middle'], [9, 10, 11, 12]],
  [['ring'], [13, 14, 15, 16]],
  [['pinky', 'little'], [17, 18, 19, 20]],
];
// 뼈의 월드 위치를 구합니다
const position = bone => bone.getWorldPosition(new THREE.Vector3());
// 뼈의 월드 회전을 구합니다
const rotation = bone => bone.getWorldQuaternion(new THREE.Quaternion());
// 두 위치 사이의 변위를 구합니다
const delta = (from, to) => to.clone().sub(from);

// 첫 번째 자식 뼈를 찾습니다
function firstChildBone(parent, bones, names, ordinal) {
  const pattern = new RegExp('(?:' + names.join('|') + ')0*' + ordinal + '(?:l|r|left|right)?$');
  return bones.find(bone => {
    if (!pattern.test(bone.name.toLowerCase().replace(/[^a-z0-9]/g, ''))) return false;
    for (let ancestor = bone.parent; ancestor; ancestor = ancestor.parent) {
      if (ancestor === parent) return true;
    }
    return false;
  });
}

// 손바닥의 방향을 나타내는 좌표축을 계산합니다
function palmBasis(across, forward) {
  if (across.lengthSq() < 1e-8 || forward.lengthSq() < 1e-8) return null;
  const y = forward.normalize();
  const z = across.normalize().cross(y);
  if (z.lengthSq() < 0.05) return null;
  z.normalize();
  const x = y.clone().cross(z);
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
}

// 손 관절을 리그에 적용할 좌표계로 변환합니다
function mappedHand(hand, forearm, bones) {
  const chains = fingers.map(([aliases, indices]) => {
    const joints = [];
    let parent = hand;
    for (let ordinal = 1; ordinal <= 4; ordinal++) {
      const match = firstChildBone(parent, bones, aliases, ordinal);
      if (!match) break;
      joints.push(match);
      parent = match;
    }
    return {joints, indices};
  });
  const index = chains[1].joints[0], middle = chains[2].joints[0], pinky = chains[4].joints[0];
  const handPos = position(hand);
  let basis;
  if (index && middle && pinky) {
    basis = palmBasis(delta(position(pinky), position(index)), delta(handPos, position(middle)));
  }
  if (!basis) {
    const direction = delta(position(forearm), handPos);
    basis = palmBasis(new THREE.Vector3(0, 1, 0), direction) ??
      palmBasis(new THREE.Vector3(0, 0, 1), direction);
  }
  if (!basis) return null;
  const palm = {bone: hand, offset: basis.invert().multiply(rotation(hand)), frames: 0, values: []};
  const digits = chains.flatMap(({joints, indices}) => joints.slice(0, 3).flatMap((bone, index) => {
    const child = joints[index + 1];
    const previous = joints[index - 1] ?? hand;
    const axis = child ? delta(position(bone), position(child)) : delta(position(previous), position(bone));
    if (axis.lengthSq() < 1e-8) return [];
    return [{
      bone, axis: axis.normalize().applyQuaternion(rotation(bone).invert()),
      base: bone.quaternion.clone(), from: indices[index], to: indices[index + 1], frames: 0, values: [],
    }];
  }));
  return {palm, digits};
}

// 현재 손 뼈 회전을 애니메이션 샘플에 기록합니다
function record(entry, observed) {
  if (observed) entry.frames++;
  const {bone, values} = entry;
  const offset = values.length - 4;
  const next = bone.quaternion;
  const dot = offset < 0 ? 1 : next.x * values[offset] + next.y * values[offset + 1] +
    next.z * values[offset + 2] + next.w * values[offset + 3];
  const sign = dot < 0 ? -1 : 1;
  values.push(next.x * sign, next.y * sign, next.z * sign, next.w * sign);
}

// 계산한 손 뼈 회전을 부모 기준 좌표계에 적용합니다
function applyLocal(entry, quaternion, time) {
  if (entry.last) {
    const elapsed = Math.min(0.12, time - entry.lastTime);
    const angle = entry.last.angleTo(quaternion);
    const limit = elapsed * 14;
    if (angle > limit) quaternion = entry.last.clone().slerp(quaternion, limit / angle);
  }
  entry.bone.quaternion.copy(quaternion);
  entry.bone.updateWorldMatrix(false, true);
  entry.last = quaternion;
  entry.lastTime = time;
  record(entry, true);
}

// 유효한 직전 손 회전을 유지합니다
function holdLocal(entry) {
  if (entry.last) {
    entry.bone.quaternion.copy(entry.last);
    entry.bone.updateWorldMatrix(false, true);
  }
  record(entry, false);
}

// 손 관절 데이터를 손가락 회전 트랙으로 변환합니다
export function addHandMotion(rig, map, bones, samples, clip) {
  if (!samples?.length) return {palmTracks: 0, fingerTracks: 0};
  rig.updateMatrixWorld(true);
  const hands = {
    left: mappedHand(map.leftHand, map.leftLower, bones),
    right: mappedHand(map.rightHand, map.rightLower, bones),
  };
  const boneById = new Map(bones.map(bone => [bone.uuid, bone]));
  const body = clip.tracks.map(track => ({
    bone: boneById.get(track.name.split('.')[0]), input: track.createInterpolant(),
  }));
  const tracks = Object.values(hands).filter(Boolean).flatMap(({palm, digits}) => [palm, ...digits]);
  const rest = new Map([...body, ...tracks].map(({bone}) => [bone, bone.quaternion.clone()]));
  const times = [];
  try {
    for (const [time, detections] of samples) {
      times.push(time);
      for (const [bone, quaternion] of rest) bone.quaternion.copy(quaternion);
      body.forEach(({bone, input}) => bone.quaternion.fromArray(input.evaluate(time)));
      rig.updateMatrixWorld(true);
      for (const [side, hand] of Object.entries(hands)) {
        if (!hand) continue;
        const raw = detections[side];
        const joints = raw?.length === 21 ? raw.map(point => new THREE.Vector3(...point)) : null;
        const {palm, digits} = hand;
        const basis = joints && palmBasis(delta(joints[17], joints[5]), delta(joints[0], joints[9]));
        if (!basis) {
          [palm, ...digits].forEach(holdLocal);
          continue;
        }
        applyLocal(palm, rotation(palm.bone.parent).invert().multiply(basis).multiply(palm.offset), time);
        for (const entry of digits) {
          const target = delta(joints[entry.from], joints[entry.to]);
          if (target.lengthSq() < 1e-8) {
            holdLocal(entry);
            continue;
          }
          target.normalize().applyQuaternion(rotation(entry.bone.parent).invert());
          const original = entry.axis.clone().applyQuaternion(entry.base);
          const local = new THREE.Quaternion().setFromUnitVectors(original, target).multiply(entry.base);
          const angle = entry.base.angleTo(local);
          if (angle > 1.9) local.slerp(entry.base, 1 - 1.9 / angle);
          applyLocal(entry, local, time);
        }
      }
    }
  } finally {
    for (const [bone, quaternion] of rest) bone.quaternion.copy(quaternion);
    rig.updateMatrixWorld(true);
  }
  let palmTracks = 0, fingerTracks = 0;
  for (const entry of tracks) {
    if (entry.frames < 2) continue;
    clip.tracks.push(new THREE.QuaternionKeyframeTrack(entry.bone.uuid + '.quaternion', times, entry.values));
    if (entry.offset) palmTracks++;
    else fingerTracks++;
  }
  return {palmTracks, fingerTracks};
}
