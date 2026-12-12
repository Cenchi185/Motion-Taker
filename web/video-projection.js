import * as THREE from 'three';
import { sourceJoints } from './joint-correspondence.js';
import { smoothRotationTracks } from './motion-smoothing.js';

const axes = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
const solvedRoles = ['hips', 'chest', 'leftUpper', 'leftLower', 'rightUpper', 'rightLower',
  'leftThigh', 'leftShin', 'rightThigh', 'rightShin', 'leftFoot', 'rightFoot', 'neck'];

// 뼈가 지정한 부모 뼈의 아래에 있는지 확인합니다
function descendsFrom(bone, ancestor) {
  for (let parent = bone.parent; parent; parent = parent.parent) {
    if (parent === ancestor) return true;
  }
  return false;
}

// 원본 영상 위치를 투영 계산에 쓸 좌표로 변환합니다
function videoPoint(points, indices, aspect) {
  const found = indices.map(index => points[index]);
  if (!found.every(point => point?.[2] >= 0.5 && point.every(Number.isFinite))) return null;
  const sum = found.reduce((value, [x, y]) => value.add(new THREE.Vector2(x * aspect, -y)), new THREE.Vector2());
  return sum.divideScalar(found.length);
}

// Weak-perspective image alignment uses a uniform scale so it cannot stretch the character.
// 원본 관절과 캐릭터를 대응시키는 카메라를 추정합니다
function estimateCamera(targets, last) {
  const center = new THREE.Vector2(), goal = new THREE.Vector2();
  let weight = 0;
  for (const observation of targets) {
    if (!observation.anchor) continue;
    observation.bone.getWorldPosition(observation.world);
    center.x += observation.world.x;
    center.y += observation.world.y;
    goal.add(observation.target);
    weight++;
  }
  if (weight < 3) return last;
  center.divideScalar(weight);
  goal.divideScalar(weight);
  let numerator = 0, denominator = 0;
  for (const {anchor, world, target} of targets) {
    if (!anchor) continue;
    const x = world.x - center.x, y = world.y - center.y;
    numerator += x * (target.x - goal.x) + y * (target.y - goal.y);
    denominator += x * x + y * y;
  }
  const scale = numerator / denominator;
  if (!Number.isFinite(scale) || scale <= 1e-6) return last;
  const stableScale = last ? THREE.MathUtils.lerp(last.scale, scale, 0.25) : scale;
  return {scale: stableScale, x: goal.x - center.x * stableScale, y: goal.y - center.y * stableScale};
}

// 캐릭터의 화면 투영과 원본 관절 사이 오차를 계산합니다
function imageError(targets, camera) {
  let error = 0;
  const point = new THREE.Vector3();
  for (const {bone, target, weight} of targets) {
    bone.getWorldPosition(point);
    error += weight * ((target.x - point.x * camera.scale - camera.x) ** 2 +
      (target.y - point.y * camera.scale - camera.y) ** 2);
  }
  return error;
}

// 투영 오차가 줄도록 뼈 회전을 보정합니다
function refine(active, camera, previous) {
  const center = new THREE.Vector3(), displacement = new THREE.Vector3();
  const derivative = new THREE.Vector3(), parent = new THREE.Quaternion();
  const candidate = new THREE.Quaternion();
  for (let pass = 0; pass < 4; pass++) {
    for (const {bone, base, targets, limit} of active) {
      if (!targets.length) continue;
      const earlier = previous.get(bone);
      const prior = earlier ? base.clone().slerp(earlier, 0.2) : base;
      bone.getWorldPosition(center);
      bone.parent.getWorldQuaternion(parent).invert();
      for (const axis of axes) {
        let gradient = 0, curvature = 0;
        for (const {bone: joint, target, world, weight} of targets) {
          joint.getWorldPosition(world);
          displacement.copy(world).sub(center);
          derivative.crossVectors(axis, displacement).multiplyScalar(camera.scale);
          const dx = target.x - world.x * camera.scale - camera.x;
          const dy = target.y - world.y * camera.scale - camera.y;
          gradient += weight * (dx * derivative.x + dy * derivative.y);
          curvature += weight * (derivative.x ** 2 + derivative.y ** 2);
        }
        const step = THREE.MathUtils.clamp(gradient / (curvature + 0.009), -0.15, 0.15);
        if (Math.abs(step) < 0.0005) continue;
        const localAxis = axis.clone().applyQuaternion(parent);
        candidate.setFromAxisAngle(localAxis, step).multiply(bone.quaternion).normalize().slerp(prior, 0.035);
        const drift = base.angleTo(candidate);
        if (drift > limit) candidate.slerp(base, 1 - limit / drift);
        bone.quaternion.copy(candidate);
        bone.updateWorldMatrix(false, true);
      }
    }
  }
}

// 영상의 화면 좌표에 맞춰 기존 모션 클립을 보정합니다
export function fitVideoProjection(rig, map, skeleton, data, initialClip, aspect, smooth = false) {
  if (!(aspect > 0) || !data.image_samples?.length) return initialClip;
  const boneById = new Map(skeleton.map(bone => [bone.uuid, bone]));
  const animated = initialClip.tracks.map(track => ({
    track, bone: boneById.get(track.name.split('.')[0]), input: track.createInterpolant(), values: [],
  }));
  const affected = new Set(animated.map(entry => entry.bone));
  const points = Object.entries(map).filter(([role, bone]) => bone && sourceJoints[role]).map(([role, bone]) => ({
    bone, indices: sourceJoints[role].indices, world: new THREE.Vector3(), role,
    anchor: ['leftUpper', 'rightUpper', 'leftThigh', 'rightThigh'].includes(role),
    weight: ['neck', 'head', 'chest', 'hips'].includes(role) ? 0.45 : 1,
  }));
  const optimizers = solvedRoles.filter(role => affected.has(map[role])).map(role => ({
    bone: map[role],
    base: new THREE.Quaternion(), limit: ['hips', 'chest'].includes(role) ? 0.24 : 0.42,
    children: points.filter(point => descendsFrom(point.bone, map[role])),
  }));
  const rest = animated.map(entry => entry.bone.quaternion.clone());
  const previous = new Map();
  const skeletonIndex = new Map(skeleton.map((bone, index) => [bone, index]));
  const edges = skeleton.flatMap((bone, index) => {
    let parent = bone.parent;
    while (parent && !skeletonIndex.has(parent)) parent = parent.parent;
    return parent ? [[skeletonIndex.get(parent), index]] : [];
  });
  const cameras = [], times = [];
  let camera = null, before = 0, after = 0, fitted = 0;
  const world = new THREE.Vector3();
  try {
    for (const [time, image] of data.image_samples) {
      const targets = points.flatMap(point => {
        point.target = videoPoint(image, point.indices, aspect);
        return point.target ? [point] : [];
      });
      animated.forEach(({bone, input}) => bone.quaternion.fromArray(input.evaluate(time)));
      rig.updateMatrixWorld(true);
      camera = estimateCamera(targets, camera);
      if (camera && targets.length >= 4) {
        for (const item of optimizers) {
          item.base.copy(item.bone.quaternion);
          item.targets = item.children.filter(point => point.target);
        }
        const originalError = imageError(targets, camera);
        refine(optimizers, camera, previous);
        let error = imageError(targets, camera);
        if (error > originalError) {
          optimizers.forEach(item => item.bone.quaternion.copy(item.base));
          rig.updateMatrixWorld(true);
          error = originalError;
        }
        before += originalError;
        after += error;
        fitted++;
        optimizers.forEach(item => previous.set(item.bone, item.bone.quaternion.clone()));
      }
      times.push(time);
      animated.forEach(({bone, values}) => {
        const next = bone.quaternion;
        const offset = values.length - 4;
        const dot = offset < 0 ? 1 : next.x * values[offset] + next.y * values[offset + 1] +
          next.z * values[offset + 2] + next.w * values[offset + 3];
        const sign = dot < 0 ? -1 : 1;
        values.push(next.x * sign, next.y * sign, next.z * sign, next.w * sign);
      });
      cameras.push(camera);
    }
  } finally {
    animated.forEach(({bone}, index) => bone.quaternion.copy(rest[index]));
    rig.updateMatrixWorld(true);
  }
  if (!fitted) throw new Error('영상에서 캐릭터 뼈대를 맞출 기준 관절이 부족해요. 어깨와 골반이 잘 보이는 구간을 선택해 주세요.');
  const clip = new THREE.AnimationClip('전신 모션 · 영상 위 뼈대 맞춤', initialClip.duration,
    animated.map(({track, values}) => new THREE.QuaternionKeyframeTrack(track.name, times, values)));
  if (smooth) smoothRotationTracks(clip.tracks);
  const projected = [];
  try {
    for (let index = 0; index < times.length; index++) {
      const view = cameras[index];
      if (!view) {
        projected.push([times[index], []]);
        continue;
      }
      animated.forEach(({bone}, trackIndex) => bone.quaternion.fromArray(clip.tracks[trackIndex].values, index * 4));
      rig.updateMatrixWorld(true);
      projected.push([times[index], skeleton.map(bone => {
        bone.getWorldPosition(world);
        return [(world.x * view.scale + view.x) / aspect, -(world.y * view.scale + view.y), 1];
      })]);
    }
  } finally {
    animated.forEach(({bone}, index) => bone.quaternion.copy(rest[index]));
    rig.updateMatrixWorld(true);
  }
  clip.heldLegFrames = initialClip.heldLegFrames;
  clip.videoProjection = {samples: projected, edges};
  clip.projectionFit = {before, after, fitted};
  return clip;
}
