import { Vector3 } from 'three';
import { drawJointLabel } from './joint-correspondence.js';

// 캐릭터 화면의 뼈대 그리기와 선택 기능을 만듭니다
export function makeRigPreview(viewport, camera, canvas) {
  const context = canvas.getContext('2d');
  const world = new Vector3();
  const points = new Map();
  let edges = [];
  let bones = [];

  // 미리보기에 사용할 뼈와 연결을 설정합니다
  function setBones(next) {
    bones = next;
    const included = new Set(bones);
    edges = bones.flatMap(bone => {
      let parent = bone.parent;
      while (parent && !included.has(parent)) parent = parent.parent;
      return parent ? [[parent, bone]] : [];
    });
  }

  // 현재 카메라로 뼈대를 화면에 그립니다
  function draw({enabled, mapped, selected, label}) {
    canvas.hidden = !enabled;
    points.clear();
    if (!enabled) return;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    const ratio = Math.min(devicePixelRatio, 2);
    if (!width || !height) return;
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(height * ratio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    for (const bone of bones) {
      bone.getWorldPosition(world).project(camera);
      if (world.z < -1 || world.z > 1) continue;
      points.set(bone, {
        x: (world.x + 1) * width / 2,
        y: (1 - world.y) * height / 2,
        depth: world.z,
      });
    }
    context.lineCap = 'round';
    for (const [parent, child] of edges) {
      const from = points.get(parent), to = points.get(child);
      if (!from || !to) continue;
      context.beginPath();
      context.moveTo(from.x, from.y);
      context.lineTo(to.x, to.y);
      context.lineWidth = 4;
      context.strokeStyle = '#0a111acd';
      context.stroke();
      context.lineWidth = 1.8;
      context.strokeStyle = parent === selected ? '#fff19d' : '#8cddf3';
      context.stroke();
    }
    const ordered = [...points].sort((a, b) => b[1].depth - a[1].depth);
    for (const [bone, point] of ordered) {
      const active = bone === selected;
      const size = active ? 6 : mapped.has(bone) ? 4 : 3;
      context.beginPath();
      context.arc(point.x, point.y, size, 0, 2 * Math.PI);
      context.fillStyle = active ? '#fff19d' : mapped.has(bone) ? '#b8f275' : '#8cddf3';
      context.fill();
      context.lineWidth = 1.5;
      context.strokeStyle = '#10202a';
      context.stroke();
    }
    const selectedPoint = points.get(selected);
    if (selectedPoint && label) drawJointLabel(context, selectedPoint, label, width, height);
  }

  // 포인터에 가까운 캐릭터 뼈를 선택합니다
  function pick(clientX, clientY) {
    const bounds = canvas.getBoundingClientRect();
    let nearest = null;
    let distance = 14;
    for (const [bone, point] of points) {
      const candidate = Math.hypot(clientX - bounds.left - point.x, clientY - bounds.top - point.y);
      if (candidate < distance - 0.25 ||
          (nearest && Math.abs(candidate - distance) <= 0.25 && point.depth < points.get(nearest).depth)) {
        nearest = bone;
        distance = candidate;
      }
    }
    return nearest;
  }

  return {setBones, draw, pick};
}
