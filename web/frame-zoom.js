const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));

export function makeFrameZoom(video, canvas, {out, reset, in: zoomIn}, redraw) {
  let scale = 1, x = 0, y = 0, pan = null;
  function apply() {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    x = clamp(x, -width * (scale - 1) / 2, width * (scale - 1) / 2);
    y = clamp(y, -height * (scale - 1) / 2, height * (scale - 1) / 2);
    video.style.transform = scale === 1 ? '' : 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
    reset.textContent = Math.round(scale * 100) + '%';
    sync();
    redraw();
  }
  function sync() {
    const available = !video.hidden && video.paused && video.readyState >= 1;
    out.disabled = reset.disabled = !available || scale === 1;
    zoomIn.disabled = !available || scale === 4;
  }
  function change(next, anchorX = canvas.clientWidth / 2, anchorY = canvas.clientHeight / 2) {
    if (!video.paused || video.hidden || video.readyState < 1) return;
    const ratio = next / scale;
    const centerX = canvas.clientWidth / 2, centerY = canvas.clientHeight / 2;
    x = anchorX - centerX - (anchorX - centerX - x) * ratio;
    y = anchorY - centerY - (anchorY - centerY - y) * ratio;
    scale = next;
    apply();
  }
  out.addEventListener('click', () => change(Math.max(1, scale - 0.5)));
  zoomIn.addEventListener('click', () => change(Math.min(4, scale + 0.5)));
  reset.addEventListener('click', () => change(1));
  canvas.addEventListener('wheel', event => {
    if (!video.paused || video.hidden || video.readyState < 1 || !(event.ctrlKey || event.altKey)) return;
    event.preventDefault();
    const bounds = canvas.getBoundingClientRect();
    change(clamp(scale + (event.deltaY < 0 ? 0.25 : -0.25), 1, 4),
      event.clientX - bounds.left, event.clientY - bounds.top);
  }, {passive: false});
  return {
    clear() { scale = 1; x = y = 0; pan = null; apply(); },
    sync,
    project(box) {
      return {...box, x: box.width / 2 + (box.x - box.width / 2) * scale + x,
        y: box.height / 2 + (box.y - box.height / 2) * scale + y, w: box.w * scale, h: box.h * scale};
    },
    beginPan(event) {
      if (scale <= 1 || !video.paused || !(event.button === 1 || (event.button === 0 && event.shiftKey))) return false;
      event.preventDefault();
      pan = {pointer: event.pointerId, x: event.clientX, y: event.clientY, baseX: x, baseY: y};
      canvas.setPointerCapture(event.pointerId);
      return true;
    },
    movePan(event) {
      if (pan?.pointer !== event.pointerId) return false;
      x = pan.baseX + event.clientX - pan.x;
      y = pan.baseY + event.clientY - pan.y;
      apply();
      return true;
    },
    endPan(event) {
      if (pan?.pointer !== event.pointerId) return false;
      pan = null;
      return true;
    },
  };
}
