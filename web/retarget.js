import * as THREE from 'three';

import { stabilizePose } from './stabilize.js';

export const roles = {
  hips: ['골반', 'skeletontorsojoint1', 'torsojoint1', 'hips', 'pelvis'],
  chest: ['가슴', 'torsojoint3', 'upperchest', 'chest', 'spine3', 'spine03', 'spine2', 'spine02'],
  neck: ['목 (선택)', 'skeletonneckjoint1', 'neckjoint1', 'neck01', 'neck'],
  head: ['머리 (선택)', 'skeletonneckjoint2', 'neckjoint2', 'head'],
  rightUpper: ['오른쪽 위팔', 'skeletonarmjointr', 'armjointr', 'armjointr1', 'rightarm', 'rightupperarm', 'upperarmr'],
  rightLower: ['오른쪽 아래팔', 'armjointr2', 'rightforearm', 'rightlowerarm', 'lowerarmr', 'forearmr'],
  rightHand: ['오른손', 'armjointr3', 'righthand', 'handr'],
  leftUpper: ['왼쪽 위팔', 'skeletonarmjointl4', 'armjointl4', 'armjointl1', 'leftarm', 'leftupperarm', 'upperarml'],
  leftLower: ['왼쪽 아래팔', 'skeletonarmjointl3', 'armjointl2', 'leftforearm', 'leftlowerarm', 'lowerarml', 'forearml'],
  leftHand: ['왼손', 'skeletonarmjointl2', 'armjointl3', 'lefthand', 'handl'],
  rightThigh: ['오른쪽 허벅지', 'legjointr1', 'rightupleg', 'rightupperleg', 'thighr'],
  rightShin: ['오른쪽 종아리', 'legjointr2', 'rightleg', 'rightlowerleg', 'calfr', 'shinr'],
  rightFoot: ['오른발', 'legjointr3', 'rightfoot', 'footr'],
  rightToe: ['오른발끝 (선택)', 'legjointr5', 'righttoebase', 'toesr', 'toer', 'ballr'],
  leftThigh: ['왼쪽 허벅지', 'legjointl1', 'leftupleg', 'leftupperleg', 'thighl'],
  leftShin: ['왼쪽 종아리', 'legjointl2', 'leftleg', 'leftlowerleg', 'calfl', 'shinl'],
  leftFoot: ['왼발', 'legjointl3', 'leftfoot', 'footl'],
  leftToe: ['왼발끝 (선택)', 'legjointl5', 'lefttoebase', 'toesl', 'toel', 'balll'],
};
// 벡터를 단위 길이로 정규화합니다
const normalized = name => name.toLowerCase().replace(/[^a-z0-9]/g, '');

// 캐릭터 리그에서 이름이 일치하는 뼈를 찾습니다
export function findBone(bones, role) {
  for (const alias of roles[role].slice(1)) {
    const exact = bones.find(bone => normalized(bone.name) === alias);
    if (exact) return exact;
    const prefixed = bones.find(bone => normalized(bone.name).endsWith(alias));
    if (prefixed) return prefixed;
  }
  if (role === 'chest') {
    const left = findBone(bones, 'leftUpper'), right = findBone(bones, 'rightUpper');
    const hips = findBone(bones, 'hips');
    for (let bone = left?.parent; bone && bone !== hips; bone = bone.parent) {
      if (bones.includes(bone) && ancestor(hips, bone) && ancestor(bone, right)) return bone;
    }
  }
  return undefined;
}

// 지정한 뼈가 다른 뼈의 상위 계층인지 확인합니다
function ancestor(parent, child) {
  for (let node = child?.parent; node; node = node.parent) {
    if (node === parent) return true;
  }
  return false;
}

const chains = [
  ['chest', 'leftUpper', 'leftLower', 'leftHand'],
  ['chest', 'rightUpper', 'rightLower', 'rightHand'],
  ['hips', 'leftThigh', 'leftShin', 'leftFoot'],
  ['hips', 'rightThigh', 'rightShin', 'rightFoot'],
  ['hips', 'chest'],
];

// 리그에 필요한 뼈 매핑을 검증합니다
export function validMapping(mapping) {
  const required = [...new Set(chains.flat())].map(role => mapping[role]);
  return required.every(Boolean) && new Set(required).size === required.length &&
    chains.every(chain => chain.slice(1).every((role, i) => ancestor(mapping[chain[i]], mapping[role])));
}

// 뼈의 월드 위치를 구합니다
const position = bone => bone.getWorldPosition(new THREE.Vector3());
// 뼈의 월드 회전을 구합니다
const rotation = bone => bone.getWorldQuaternion(new THREE.Quaternion());
// 두 위치의 중간점을 구합니다
const midpoint = (a, b) => a.clone().lerp(b, 0.5);
// 두 위치 사이의 변위를 구합니다
const delta = (a, b) => b.clone().sub(a);
// 두 점 사이의 방향을 구합니다
const direction = (a, b) => delta(a, b).normalize();

// 방향 벡터로 회전 계산용 좌표축을 만듭니다
function basis(right, left, up) {
  const x = direction(right, left);
  const z = x.clone().cross(up).normalize();
  if (z.lengthSq() < 0.5) return null;
  const y = z.clone().cross(x);
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
}

// 팔다리의 방향과 굽힘 평면을 기준으로 좌표축을 만듭니다
function limbBasis(axis, normal) {
  const side = normal.clone().cross(axis).normalize();
  return new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(axis, side, normal)
  );
}

// 팔다리 뼈와 기준 자세를 운동 사슬로 구성합니다
function makeChain(thigh, shin, foot, indices, restHipsBasis, arm = false) {
  const from = position(thigh), mid = position(shin), tip = position(foot);
  const upper = direction(from, mid);
  const lower = direction(mid, tip);
  if (!upper.lengthSq() || !lower.lengthSq()) throw new Error('다리 뼈 사이의 거리가 너무 짧아요.');
  const normal = upper.clone().cross(lower);
  if (normal.lengthSq() < 0.01) {
    const back = new THREE.Vector3(0, 0, arm ? 1 : -1).applyQuaternion(restHipsBasis);
    normal.copy(upper).cross(back);
    if (normal.lengthSq() < 0.01) {
      normal.copy(upper).cross(new THREE.Vector3(1, 0, 0).applyQuaternion(restHipsBasis));
    }
  }
  normal.normalize();
  return {
    indices,
    lengths: [from.distanceTo(mid), mid.distanceTo(tip)],
    arm,
    upper: {bone: thigh, offset: limbBasis(upper, normal).invert().multiply(rotation(thigh)), frames: []},
    lower: {bone: shin, offset: limbBasis(lower, normal).invert().multiply(rotation(shin)), frames: []},
    bend: null,
  };
}

// 벡터를 지정 평면에 투영합니다
function projectOntoPlane(vector, axis) {
  return vector.addScaledVector(axis, -vector.dot(axis));
}

// 허벅지와 종아리 길이를 고려해 다리 위치를 풉니다
function solveLeg(leg, joints, bodyBasis, time) {
  const [hip, knee, ankle] = leg.indices.map(index => joints[index]);
  const upper = direction(hip, knee);
  const lower = direction(knee, ankle);
  if (!upper.lengthSq() || !lower.lengthSq()) return null;
  const observed = projectOntoPlane(lower.clone(), upper);
  const angle = Math.min(upper.angleTo(lower), THREE.MathUtils.degToRad(155));
  let prior = leg.bend?.direction.clone().applyQuaternion(bodyBasis) ??
    new THREE.Vector3(0, 0, -1).applyQuaternion(bodyBasis);
  projectOntoPlane(prior, upper);
  if (prior.lengthSq() < 0.01) {
    prior = projectOntoPlane(new THREE.Vector3(1, 0, 0).applyQuaternion(bodyBasis), upper);
  }
  prior.normalize();
  // A nearly straight knee gives a poorly conditioned bend plane.
  const strength = THREE.MathUtils.smoothstep(observed.length(), 0.12, 0.42);
  if (strength > 0) {
    const turn = new THREE.Quaternion().setFromUnitVectors(prior, observed.normalize());
    const radians = turn.angleTo(new THREE.Quaternion());
    const maxTurn = leg.bend ? Math.min(0.4, (time - leg.bend.time) * 7) : Math.PI;
    if (radians > 1e-6) {
      prior.applyQuaternion(new THREE.Quaternion().slerp(turn, Math.min(strength, maxTurn / radians)));
    }
    projectOntoPlane(prior, upper).normalize();
  }
  leg.bend = {direction: prior.clone().applyQuaternion(bodyBasis.clone().invert()), time};
  const normal = upper.clone().cross(prior).normalize();
  const constrainedLower = upper.clone().multiplyScalar(Math.cos(angle)).addScaledVector(prior, Math.sin(angle));
  return [limbBasis(upper, normal), limbBasis(constrainedLower, normal)];
}

// 원본 관절 사슬의 길이를 계산합니다
function sourceChainLength(frames, indices) {
  const lengths = [];
  for (const [, points] of frames) {
    if (!indices.every(index => points[index]?.[3] >= 0.5)) continue;
    const [root, joint, tip] = indices.map(index => new THREE.Vector3(...points[index].slice(0, 3)));
    const length = root.distanceTo(joint) + joint.distanceTo(tip);
    if (length > 1e-4) lengths.push(length);
  }
  lengths.sort((a, b) => a - b);
  return lengths[Math.floor(lengths.length / 2)];
}

// 원본 팔다리 움직임을 캐릭터 뼈 길이에 맞춥니다
function fitChain(chain, joints, torsoBasis, time) {
  const [root, middle, tip] = chain.indices.map(index => joints[index]);
  const offset = delta(root, tip);
  const measuredDistance = offset.length();
  if (!chain.sourceLength || measuredDistance < 1e-5) return null;

  const axis = offset.divideScalar(measuredDistance);
  const [upperLength, lowerLength] = chain.lengths;
  const reach = upperLength + lowerLength;
  // Clamp to a reachable position while keeping both segment lengths.
  const maxBend = THREE.MathUtils.degToRad(155);
  const minimumReach = Math.sqrt(upperLength ** 2 + lowerLength ** 2 +
    2 * upperLength * lowerLength * Math.cos(maxBend));
  const distance = THREE.MathUtils.clamp(measuredDistance * reach / chain.sourceLength,
    minimumReach, reach * (1 - 1e-5));

  const measuredPole = projectOntoPlane(delta(root, middle), axis);
  const measuredStrength = measuredPole.length() / chain.sourceLength;
  const prior = chain.bend?.direction.clone().applyQuaternion(torsoBasis) ??
    new THREE.Vector3(0, 0, chain.arm ? -1 : 1).applyQuaternion(torsoBasis);
  projectOntoPlane(prior, axis);
  if (prior.lengthSq() < 0.01) {
    projectOntoPlane(prior.set(1, 0, 0).applyQuaternion(torsoBasis), axis);
  }
  prior.normalize();
  const strength = THREE.MathUtils.smoothstep(measuredStrength, 0.025, 0.12);
  if (strength > 0) {
    const turn = new THREE.Quaternion().setFromUnitVectors(prior, measuredPole.normalize());
    const angle = turn.angleTo(new THREE.Quaternion());
    const limit = chain.bend ? Math.min(0.4, (time - chain.bend.time) * 7) : Math.PI;
    if (angle > 1e-6) prior.applyQuaternion(new THREE.Quaternion().slerp(turn, Math.min(strength, limit / angle)));
  }
  projectOntoPlane(prior, axis).normalize();
  chain.bend = {direction: prior.clone().applyQuaternion(torsoBasis.clone().invert()), time};

  const along = (upperLength ** 2 - lowerLength ** 2 + distance ** 2) / (2 * distance);
  const height = Math.sqrt(Math.max(0, upperLength ** 2 - along ** 2));
  const midpoint = axis.clone().multiplyScalar(along).addScaledVector(prior, height);
  const upper = midpoint.clone().normalize();
  const lower = axis.clone().multiplyScalar(distance).sub(midpoint).normalize();
  const normal = upper.clone().cross(lower).normalize();
  return [limbBasis(upper, normal), limbBasis(lower, normal)];
}

// 영상 포즈를 캐릭터의 회전 애니메이션 클립으로 변환합니다
export function makeClip(rig, map, data, method = 'direction') {
  if (!validMapping(map)) throw new Error('캐릭터의 전신 뼈 연결을 확인해 주세요.');
  rig.updateMatrixWorld(true);
  // 기준 자세에서 몸통 방향을 구합니다
  const restTorso = (bone, right, left, up) => {
    const restBasis = basis(position(right), position(left), up);
    if (!restBasis) throw new Error('캐릭터의 몸통 기준 방향을 계산할 수 없어요.');
    return {bone, offset: restBasis.invert().multiply(rotation(bone)), frames: []};
  };
  const restHips = midpoint(position(map.leftThigh), position(map.rightThigh));
  const restShoulders = midpoint(position(map.leftUpper), position(map.rightUpper));
  const torsoUp = delta(restHips, restShoulders);
  const restHipsBasis = basis(position(map.rightThigh), position(map.leftThigh), torsoUp);
  const hips = restTorso(map.hips, map.rightThigh, map.leftThigh, torsoUp);
  const chest = restTorso(map.chest, map.rightUpper, map.leftUpper, torsoUp);

  // 캐릭터 팔다리 하나의 자세를 계산합니다
  function limb(bone, child, from, to) {
    const axis = direction(position(bone), position(child));
    if (!axis.lengthSq()) throw new Error('지정한 뼈 사이의 거리가 너무 짧아요.');
    return {bone, axis: axis.applyQuaternion(rotation(bone).invert()), from, to, frames: []};
  }

  const fitting = method === 'fit';
  const frames = stabilizePose(data.samples);
  const segments = fitting ? [] : [
    limb(map.leftUpper, map.leftLower, 11, 13),
    limb(map.leftLower, map.leftHand, 13, 15),
    limb(map.rightUpper, map.rightLower, 12, 14),
    limb(map.rightLower, map.rightHand, 14, 16),
  ];
  const legs = [
    makeChain(map.leftThigh, map.leftShin, map.leftFoot, [23, 25, 27], restHipsBasis),
    makeChain(map.rightThigh, map.rightShin, map.rightFoot, [24, 26, 28], restHipsBasis),
  ];
  const arms = fitting ? [
    makeChain(map.leftUpper, map.leftLower, map.leftHand, [11, 13, 15], restHipsBasis, true),
    makeChain(map.rightUpper, map.rightLower, map.rightHand, [12, 14, 16], restHipsBasis, true),
  ] : [];
  const chains = [...legs, ...arms];
  if (fitting) chains.forEach(chain => { chain.sourceLength = sourceChainLength(frames, chain.indices); });
  const legTracks = chains.flatMap(chain => [chain.upper, chain.lower]);
  const required = [hips, chest, ...segments, ...legTracks];
  if (ancestor(map.leftFoot, map.leftToe)) segments.push(limb(map.leftFoot, map.leftToe, 27, 31));
  if (ancestor(map.rightFoot, map.rightToe)) segments.push(limb(map.rightFoot, map.rightToe, 28, 32));
  const occupied = new Set([...required, ...segments].map(track => track.bone));
  if (!occupied.has(map.neck) && ancestor(map.chest, map.neck) && ancestor(map.neck, map.head)) {
    segments.push(limb(map.neck, map.head, 33, 34));
  }

  const tracks = [hips, chest, ...legTracks, ...segments];
  for (const track of tracks) track.rest = track.bone.quaternion.clone();
  const observations = new Map(tracks.map(track => [track, 0]));
  let heldLegFrames = 0;
  // 추적 좌표를 사용할 수 있는지 판단합니다
  const usable = (sample, indices) => indices.every(index => sample[index]?.[3] >= 0.5);
  // 현재 뼈 회전을 키프레임에 추가합니다
  function addFrame(track, time, quaternion, observed = true) {
    if (observed) observations.set(track, observations.get(track) + 1);
    const last = track.frames.at(-1);
    const previous = last?.[1];
    if (observed && previous) {
      const angle = previous.angleTo(quaternion);
      const allowed = Math.min(0.7, (time - last[0]) * 12);
      if (angle > allowed) quaternion = previous.clone().slerp(quaternion, allowed / angle);
    }
    if (previous && previous.dot(quaternion) < 0) {
      quaternion.set(-quaternion.x, -quaternion.y, -quaternion.z, -quaternion.w);
    }
    track.bone.quaternion.copy(quaternion);
    track.bone.updateWorldMatrix(false, true);
    track.frames.push([time, quaternion]);
  }
  // 원본의 몸통 방향을 캐릭터에 적용합니다
  function poseTorso(track, time, bodyBasis) {
    if (!bodyBasis) return;
    const local = rotation(track.bone.parent).invert().multiply(bodyBasis).multiply(track.offset);
    addFrame(track, time, local);
  }
  // 관절 정보가 부족할 때 직전 유효 자세를 유지합니다
  function hold(track, time) {
    const last = track.frames.at(-1);
    if (last) addFrame(track, time, last[1].clone(), false);
  }
  let hipsBasis = restHipsBasis;
  try {
    for (const [time, points] of frames) {
      const joints = points.map(point => new THREE.Vector3(...point.slice(0, 3)));
      joints.push(midpoint(joints[11], joints[12]), midpoint(joints[7], joints[8]));
      const up = delta(midpoint(joints[23], joints[24]), joints[33]);
      if (usable(points, [11, 12, 23, 24])) {
        hipsBasis = basis(joints[24], joints[23], up) ?? hipsBasis;
        poseTorso(hips, time, hipsBasis);
        poseTorso(chest, time, basis(joints[12], joints[11], up));
      } else {
        hold(hips, time);
        hold(chest, time);
      }
      let missingLeg = false;
      for (const leg of chains) {
        const solved = !usable(points, leg.indices) ? null : fitting
          ? fitChain(leg, joints, hipsBasis, time) : solveLeg(leg, joints, hipsBasis, time);
        if (solved) {
          poseTorso(leg.upper, time, solved[0]);
          poseTorso(leg.lower, time, solved[1]);
        } else {
          if (!leg.arm) missingLeg = true;
          hold(leg.upper, time);
          hold(leg.lower, time);
        }
      }
      if (missingLeg) heldLegFrames++;
      segments.forEach(track => {
        const jointsNeeded = track.from === 33 ? [11, 12, 7, 8] : [track.from, track.to];
        if (!usable(points, jointsNeeded)) {
          hold(track, time);
          return;
        }
        const target = direction(joints[track.from], joints[track.to]);
        if (!target.lengthSq()) return;
        target.applyQuaternion(rotation(track.bone.parent).invert());
        const base = track.rest;
        const from = track.axis.clone().applyQuaternion(base);
        const local = new THREE.Quaternion().setFromUnitVectors(from, target).multiply(base);
        addFrame(track, time, local);
      });
    }
  } finally {
    tracks.forEach(track => track.bone.quaternion.copy(track.rest));
    rig.updateMatrixWorld(true);
  }
  if (required.some(track => observations.get(track) < 2)) {
    throw new Error('전신 관절을 충분히 찾지 못했어요. 양팔과 양다리가 화면에 보이는 영상을 사용해 주세요.');
  }
  const keyframes = tracks.filter(track => observations.get(track) >= 2).map(({bone, frames}) =>
    new THREE.QuaternionKeyframeTrack(bone.uuid + '.quaternion', frames.map(frame => frame[0]),
      frames.flatMap(([, quaternion]) => quaternion.toArray())));
  const clip = new THREE.AnimationClip(fitting ? '전신 모션 · 캐릭터 뼈대 맞춤' : '전신 모션 · 관절 방향 기준', data.duration, keyframes);
  clip.heldLegFrames = heldLegFrames;
  return clip;
}
