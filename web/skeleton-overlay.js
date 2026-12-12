import { drawJointLabel } from './joint-correspondence.js';

const lines = [
  [0, 2], [0, 5], [2, 7], [5, 8],
  [11, 12], [11, 23], [12, 24], [23, 24],
  [11, 13], [13, 15], [15, 17], [15, 19], [15, 21], [17, 19],
  [23, 25], [25, 27], [27, 29], [27, 31], [29, 31],
  [12, 14], [14, 16], [16, 18], [16, 20], [16, 22], [18, 20],
  [24, 26], [26, 28], [28, 30], [28, 32], [30, 32],
];
const indices = [...new Set(lines.flat())];

// 재생 시간에 가장 가까운 관절 샘플을 찾습니다
function nearestFrame(samples, time) {
  let low = 0, high = samples.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples[middle][0] < time) low = middle + 1;
    else high = middle;
  }
  const candidates = [samples[low - 1], samples[low]].filter(Boolean);
  const closest = candidates.reduce((best, next) =>
    !best || Math.abs(next[0] - time) < Math.abs(best[0] - time) ? next : best, null);
  return closest && Math.abs(closest[0] - time) <= 0.09 ? closest : null;
}

// 영상과 같은 위치에 관절을 그리는 오버레이를 만듭니다
export function makeOverlay(canvas, video, toggle, style = {}) {
  const context = canvas.getContext('2d');
  let lastSample, lastWidth, lastHeight, lastSelection;

  // 현재 프레임의 관절과 연결선 및 대응 표시를 그립니다
  return function update(samples, time, selection, connections = lines) {
    const enabled = Boolean(samples && toggle.checked && !video.hidden);
    canvas.hidden = !enabled;
    if (!enabled) {
      lastSample = undefined;
      return;
    }
    const sample = time == null ? null : nearestFrame(samples, time);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (lastSample === sample && width === lastWidth && height === lastHeight && selection === lastSelection) return;
    lastSample = sample;
    lastWidth = width;
    lastHeight = height;
    lastSelection = selection;
    const dpr = Math.min(devicePixelRatio, 2);
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);
    if (!sample?.[1].length || !video.videoWidth || !video.videoHeight || !width || !height) return;

    // Match the video's object-fit: contain box, including letterbox offsets.
    const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
    const contentWidth = video.videoWidth * scale;
    const contentHeight = video.videoHeight * scale;
    const left = (width - contentWidth) / 2;
    const top = (height - contentHeight) / 2;
    const points = sample[1].map(([x, y, confidence]) =>
      confidence >= 0.5 && Number.isFinite(x) && Number.isFinite(y)
        ? [left + x * contentWidth, top + y * contentHeight] : null
    );
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.beginPath();
    for (const [a, b] of connections) {
      if (!points[a] || !points[b]) continue;
      context.moveTo(...points[a]);
      context.lineTo(...points[b]);
    }
    context.lineWidth = 5;
    context.strokeStyle = '#101613c0';
    context.stroke();
    context.lineWidth = style.lineWidth ?? 2.5;
    context.strokeStyle = style.line ?? '#b8f275';
    context.stroke();
    for (const index of connections === lines ? indices : new Set(connections.flat())) {
      if (!points[index]) continue;
      context.beginPath();
      context.arc(...points[index], 3, 0, Math.PI * 2);
      context.fillStyle = style.dot ?? '#e4ffbd';
      context.fill();
      context.lineWidth = 1;
      context.strokeStyle = '#101613';
      context.stroke();
    }
    const matches = selection?.indices.map(index => points[index]);
    if (matches?.every(Boolean)) {
      const x = matches.reduce((sum, point) => sum + point[0], 0) / matches.length;
      const y = matches.reduce((sum, point) => sum + point[1], 0) / matches.length;
      context.beginPath();
      context.arc(x, y, 6, 0, Math.PI * 2);
      context.fillStyle = '#fff19d';
      context.fill();
      context.lineWidth = 2;
      context.strokeStyle = '#101613';
      context.stroke();
      drawJointLabel(context, {x, y}, selection.label, width, height);
    }
  };
}
