const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function createFilmstrip(id, onSeek, onRange, limit = Infinity) {
  const scroll = document.getElementById(id + '-scroll');
  const track = document.getElementById(id + '-track');
  const frames = track.querySelector('.film-frames');
  const knobs = [...track.querySelectorAll('.film-handle')];
  const playhead = track.querySelector('.film-playhead');
  const selection = track.querySelector('.film-selection');
  const before = track.querySelector('.before');
  const after = track.querySelector('.after');
  let duration = 0, start = 0, end = 0, drag = null, cursor = 0, generation = 0;
  const pct = time => (duration ? time / duration * 100 : 0) + '%';
  const timeAt = clientX => {
    const bounds = track.getBoundingClientRect();
    return clamp((clientX - bounds.left) / bounds.width * duration, 0, duration);
  };
  function update() {
    before.style.width = pct(start);
    after.style.width = pct(duration - end);
    selection.style.left = knobs[0].style.left = pct(start);
    selection.style.right = pct(duration - end);
    knobs[1].style.left = pct(end);
    playhead.style.left = pct(cursor);
    knobs.forEach((knob, index) => {
      knob.setAttribute('aria-valuetext', (index ? end : start).toFixed(2) + '초');
      knob.title = (index ? '끝점 ' : '시작점 ') + knob.getAttribute('aria-valuetext');
    });
  }
  function move(edge, time) {
    const minLength = Math.min(0.05, duration);
    time = Math.round(time * 100) / 100;
    if (edge === 'start') start = clamp(time, Math.max(0, end - limit), end - minLength);
    else end = clamp(time, start + minLength, Math.min(duration, start + limit));
    const exact = edge === 'start' ? start : end;
    onRange(start, end);
    onSeek(exact, true);
    update();
  }
  for (const knob of knobs) {
    knob.addEventListener('pointerdown', event => {
      if (!duration || event.button !== 0) return;
      event.stopPropagation();
      knob.focus();
      drag = {edge: knob.dataset.edge, pointer: event.pointerId};
      knob.setPointerCapture(event.pointerId);
    });
    knob.addEventListener('pointermove', event => {
      if (drag?.pointer === event.pointerId) {
        const bounds = scroll.getBoundingClientRect();
        if (event.clientX > bounds.right - 24) scroll.scrollLeft += 15;
        if (event.clientX < bounds.left + 24) scroll.scrollLeft -= 15;
        move(drag.edge, timeAt(event.clientX));
      }
    });
    knob.addEventListener('lostpointercapture', () => { drag = null; });
    knob.addEventListener('keydown', event => {
      const direction = {ArrowLeft: -1, ArrowRight: 1}[event.key];
      if (!direction || !duration) return;
      event.preventDefault();
      const now = knob.dataset.edge === 'start' ? start : end;
      move(knob.dataset.edge, now + direction * (event.shiftKey ? 1 : 0.1));
    });
  }
  track.addEventListener('click', event => {
    if (!duration || event.target.closest('.film-handle')) return;
    onSeek(timeAt(event.clientX), false);
  });
  function clear() {
    generation++;
    duration = start = end = cursor = 0;
    frames.replaceChildren();
    update();
  }
  function setup(seconds, range = null) {
    clear();
    duration = seconds;
    start = range?.start ?? 0;
    end = range?.end ?? Math.min(seconds, limit);
    scroll.scrollLeft = 0;
    track.style.width = 'max(100%, ' + Math.round(clamp(seconds * 84, 0, 24000)) + 'px)';
    update();
    if (seconds <= 0) return [];
    const count = Math.min(100, Math.max(5, Math.ceil(seconds * 0.85), Math.round(scroll.clientWidth / 105)));
    const list = Array.from({length: count}, (_, index) => {
      const time = seconds * index / count;
      const wrapper = document.createElement('div');
      wrapper.className = 'film-frame';
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 90;
      const label = document.createElement('span');
      label.textContent = time.toFixed(1) + '초';
      wrapper.append(canvas, label);
      frames.append(wrapper);
      return {canvas, time};
    });
    return list;
  }
  return {
    clear, setup,
    get generation() { return generation; },
    setCursor(value) { cursor = clamp(value, 0, duration); playhead.style.left = pct(cursor); },
  };
}

export function drawThumbnail(canvas, source, width, height) {
  if (!width || !height) return;
  const context = canvas.getContext('2d');
  const scale = Math.min(canvas.width / width, canvas.height / height);
  const w = width * scale, h = height * scale;
  context.fillStyle = '#101722';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
}

export async function videoThumbnails(strip, frames, url) {
  const generation = strip.generation;
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  function waitFor(event, ready = () => false) {
    if (ready()) return Promise.resolve(true);
    return new Promise(resolve => {
      const timeout = setTimeout(() => finish(false), 4000);
      function finish(ok) {
        clearTimeout(timeout);
        video.removeEventListener(event, pass);
        video.removeEventListener('error', fail);
        resolve(ok);
      }
      function pass() { finish(true); }
      function fail() { finish(false); }
      video.addEventListener(event, pass, {once: true});
      video.addEventListener('error', fail, {once: true});
    });
  }
  video.src = url;
  try {
    if (!await waitFor('loadeddata', () => video.readyState >= 2)) return;
    for (const {canvas, time} of frames) {
      if (generation !== strip.generation) return;
      if (Math.abs(video.currentTime - time) > 0.001) {
        const seeked = waitFor('seeked');
        video.currentTime = time;
        if (!await seeked) return;
      }
      drawThumbnail(canvas, video, video.videoWidth, video.videoHeight);
    }
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}
