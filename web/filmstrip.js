// 값을 지정한 범위로 제한합니다
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// 프레임 썸네일과 구간 핸들을 조작하는 타임라인을 만듭니다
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
  // 영상 시간을 타임라인 백분율로 변환합니다
  const pct = time => (duration ? time / duration * 100 : 0) + '%';
  // 포인터 위치를 영상 시간으로 바꿉니다
  const timeAt = clientX => {
    const bounds = track.getBoundingClientRect();
    return clamp((clientX - bounds.left) / bounds.width * duration, 0, duration);
  };
  // 선택 구간과 재생 위치를 타임라인에 표시합니다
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
  // 구간 핸들을 옮기고 허용 길이를 적용합니다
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
    // 포인터 누르기 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
    knob.addEventListener('pointerdown', event => {
      if (!duration || event.button !== 0) return;
      event.stopPropagation();
      knob.focus();
      drag = {edge: knob.dataset.edge, pointer: event.pointerId};
      knob.setPointerCapture(event.pointerId);
    });
    // 포인터 이동 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
    knob.addEventListener('pointermove', event => {
      if (drag?.pointer === event.pointerId) {
        const bounds = scroll.getBoundingClientRect();
        if (event.clientX > bounds.right - 24) scroll.scrollLeft += 15;
        if (event.clientX < bounds.left + 24) scroll.scrollLeft -= 15;
        move(drag.edge, timeAt(event.clientX));
      }
    });
    // lostpointercapture 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
    knob.addEventListener('lostpointercapture', () => { drag = null; });
    // 키 입력 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
    knob.addEventListener('keydown', event => {
      const direction = {ArrowLeft: -1, ArrowRight: 1}[event.key];
      if (!direction || !duration) return;
      event.preventDefault();
      const now = knob.dataset.edge === 'start' ? start : end;
      move(knob.dataset.edge, now + direction * (event.shiftKey ? 1 : 0.1));
    });
  }
  // 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
  track.addEventListener('click', event => {
    if (!duration || event.target.closest('.film-handle')) return;
    onSeek(timeAt(event.clientX), false);
  });
  // 이전 썸네일과 구간 상태를 비웁니다
  function clear() {
    generation++;
    duration = start = end = cursor = 0;
    frames.replaceChildren();
    update();
  }
  // 영상 길이에 맞춰 타임라인과 썸네일 슬롯을 구성합니다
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

// 영상 프레임을 작은 캔버스에 그립니다
export function drawThumbnail(canvas, source, width, height) {
  if (!width || !height) return;
  const context = canvas.getContext('2d');
  const scale = Math.min(canvas.width / width, canvas.height / height);
  const w = width * scale, h = height * scale;
  context.fillStyle = '#101722';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
}

// 각 타임라인 위치의 영상 썸네일을 채웁니다
export async function videoThumbnails(strip, frames, url) {
  const generation = strip.generation;
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  // 미디어 이벤트가 발생하거나 제한 시간이 끝날 때까지 기다립니다
  function waitFor(event, ready = () => false) {
    if (ready()) return Promise.resolve(true);
    return new Promise(resolve => {
      const timeout = setTimeout(() => finish(false), 4000);
      // 이벤트 대기를 끝내고 리스너를 정리합니다
      function finish(ok) {
        clearTimeout(timeout);
        video.removeEventListener(event, pass);
        video.removeEventListener('error', fail);
        resolve(ok);
      }
      // 미디어 이벤트가 성공적으로 발생했음을 처리합니다
      function pass() { finish(true); }
      // 미디어 오류로 이벤트 대기를 종료합니다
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
