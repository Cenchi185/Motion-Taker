import { createFilmstrip, videoThumbnails } from './filmstrip.js';
import { jointLines, jointNames } from './partial-clip.js';
import { makeFrameZoom } from './frame-zoom.js';
import { samplesFor } from './sample-catalog.js';

// ID로 화면 요소를 찾습니다
const $ = id => document.getElementById(id);
const main = $('main-workspace');
const workspace = $('custom-workspace');
const video = $('custom-video');
const canvas = $('custom-canvas');
const context = canvas.getContext('2d');
const zoom = makeFrameZoom(video, canvas, {out: $('custom-zoom-out'), reset: $('custom-zoom-reset'), in: $('custom-zoom-in')}, draw);
const buttons = [$('tab-main'), $('tab-custom'), $('tab-compare')];
const modes = {pick: $('custom-pick'), correct: $('custom-correct'), feature: $('custom-feature'), joints: $('custom-toggle-joint')};
const instructions = {
  pick: '영상을 멈추고 추적할 사람의 몸을 클릭하세요.',
  correct: '기준 프레임의 관절점을 끌어 옮기세요. 선택한 점은 방향키로도 옮길 수 있어요.',
  joints: '영상의 관절점이나 아래 목록을 눌러 내보낼 관절을 고르세요.',
  feature: '빈 곳 클릭으로 추가 · 점 우클릭으로 삭제 · 점에서 점으로 드래그해 연결 · 확대 후 Shift+드래그로 화면 이동',
};

let file, url, range, anchor, result, request, loadingSample;
let extraction = null, animalSearch = null;
let mode = 'pick', drag = null, focusedJoint = null, busy = false;
const selected = new Set(), checkboxes = new Map();
let kind = 'human', regionDrag = null, pointGesture = null;
let names = jointNames;
const humanGroups = [
  ['오른팔', [12, 14, 16]], ['왼팔', [11, 13, 15]],
  ['오른다리', [24, 26, 28, 30, 32]], ['왼다리', [23, 25, 27, 29, 31]],
  ['기타', [0]],
];
const animalNames = new Map([
  [0,'왼쪽 눈'], [1,'오른쪽 눈'], [2,'코'], [3,'목'], [4,'꼬리 시작점'],
  [5,'왼쪽 앞 어깨'], [6,'왼쪽 앞 팔꿈치'], [7,'왼쪽 앞발'],
  [8,'오른쪽 앞 어깨'], [9,'오른쪽 앞 팔꿈치'], [10,'오른쪽 앞발'],
  [11,'왼쪽 골반'], [12,'왼쪽 뒷무릎'], [13,'왼쪽 뒷발'],
  [14,'오른쪽 골반'], [15,'오른쪽 뒷무릎'], [16,'오른쪽 뒷발'],
]);
const animalGroups = [
  ['오른쪽 앞다리',[8,9,10]], ['왼쪽 앞다리',[5,6,7]],
  ['오른쪽 뒷다리',[14,15,16]], ['왼쪽 뒷다리',[11,12,13]], ['머리·몸통',[0,1,2,3,4]],
];

// 선택한 대상 종류의 표시 이름을 반환합니다
function kindLabel() {
  return {human:'사람', animal:'동물', object:'물체'}[kind];
}

// 편집 모드와 대상 종류에 맞는 안내를 고릅니다
function guide() {
  if (mode === 'pick' && kind !== 'human') {
    return kind === 'animal' ? '동물 몸통을 클릭하거나 전체를 둘러싸도록 드래그하세요.' :
      '물체 안쪽을 클릭하면 윤곽과 특징점을 찾아요. 영역을 직접 드래그해서 고를 수도 있어요.';
  }
  if (kind === 'object' && mode === 'correct') return '기준 프레임에서 특징점을 끌어 옮기세요.';
  if (kind === 'object' && mode === 'joints') return '영상의 특징점이나 목록에서 내보낼 점을 고르세요.';
  return instructions[mode];
}

// 작업 탭을 전환하고 선택 상태를 갱신합니다
function switchTab(index) {
  if (index !== 1) video.pause();
  if (index !== 0) $('video').pause();
  $('compare-workspace').hidden = index !== 2;
  document.dispatchEvent(new CustomEvent('workspace-change', {detail: index}));
  main.hidden = index !== 0;
  workspace.hidden = index !== 1;
  buttons.forEach((button, position) => {
    button.setAttribute('aria-selected', String(index === position));
    button.tabIndex = index === position ? 0 : -1;
  });
  if (index === 1) {
    draw();
    buildFilm();
  }
}
buttons.forEach((button, index) => {
  button.addEventListener('click', () => switchTab(index));
  // 키 입력 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
  button.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? 2 : (index + (event.key === 'ArrowRight' ? 1 : 2)) % 3;
    switchTab(next);
    buttons[next].focus();
  });
});

// 사용자 지정 관절 작업의 안내나 오류를 표시합니다
function status(message, error = false) {
  $('custom-status').textContent = message;
  $('custom-status').classList.toggle('error', error);
}

// 기존 추출 결과를 지웁니다
function resetResult() {
  result = null;
  $('custom-result').hidden = true;
}

const animalStates = {
  observed: ['#68ed94', '검출·추적'], predicted: ['#ffd34f', '움직임 예측'],
  restored: ['#5da9ff', '골격·보간 복원'], review: ['#ff6363', '수정 필요'],
  manual: ['#edb7ff', '직접 수정'],
};
const legend = $('animal-key');
for (const [color, label] of Object.values(animalStates)) {
  const item = document.createElement('span');
  item.style.setProperty('--joint-color', color);
  item.textContent = label;
  legend.append(item);
}

// 선택과 작업 상태에 맞춰 편집 화면을 갱신합니다
function update() {
  legend.hidden = kind !== 'animal' || !anchor;
  const extracting = busy && extraction !== null && request === extraction && !extraction.signal.aborted;
  const findingAnimal = busy && animalSearch !== null && request === animalSearch && !animalSearch.signal.aborted;
  $('custom-input-panel').classList.toggle('is-extracting', extracting || findingAnimal);
  const loaded = Boolean(file && range);
  const validAnchor = Boolean(anchor && range &&
    anchor.time >= range.start - 0.00001 && anchor.time <= range.end + 0.00001);
  ['custom-play', 'custom-back', 'custom-forward'].forEach(id => { $(id).disabled = !loaded; });
  Object.entries(modes).forEach(([key, button]) => {
    button.disabled = !loaded || busy || (!['pick', 'feature'].includes(key) && !anchor);
    if (key === 'feature') button.hidden = kind !== 'object';
    button.setAttribute('aria-pressed', String(mode === key));
  });
  $('custom-extract').disabled = busy || !validAnchor || !selected.size;
  $('custom-reset').disabled = busy || !anchor || !Object.keys(anchor.edits).length;
  $('custom-anchor').textContent = anchor ? '기준 프레임 · ' + anchor.time.toFixed(2) + '초' : '기준 프레임 미선택';
  $('custom-instruction').textContent = anchor && !validAnchor
    ? '타임라인의 구간에 기준 프레임을 포함해 주세요.' : guide();
  modes.pick.textContent = findingAnimal ? '동물 추적점 찾는 중…' : kindLabel() + ' 선택';
  $('custom-range').textContent = range ? range.start.toFixed(2) + '–' + range.end.toFixed(2) + '초' : '';
  $('custom-result').hidden = !result;
  $('custom-save').disabled = !selected.size;
  $('custom-apply').disabled = !selected.size;
  $('custom-apply').hidden = kind !== 'human';
  $('custom-kind').disabled = busy;
  zoom.sync();
  $('custom-toggle-joint').textContent = kind === 'object' ? '영상에서 특징점 고르기' : '영상에서 관절 고르기';
  $('custom-correct').textContent = kind === 'object' ? '특징점 이동' : '관절점 이동';
  $('custom-extract').textContent = extracting ? '추출 중…' : kind === 'object' ? '선택 특징점 추출' : '선택 관절 추출';
  if (result) $('custom-result-info').textContent = selected.size + (kind === 'object' ? '개 특징점 · ' : '개 관절 · ') + result.data.tracked + '/' +
    result.data.samples.length + '프레임 추적';
  for (const [joint, input] of checkboxes) {
    input.disabled = !anchor || busy;
    input.checked = selected.has(joint);
  }
  workspace.querySelectorAll('.joint-region button, .custom-groups button').forEach(button => { button.disabled = !anchor || busy; });
  $('custom-select-all').disabled = !anchor || busy || !checkboxes.size || selected.size === checkboxes.size;
  $('custom-clear-all').disabled = !anchor || busy || !selected.size;
}

// 편집 모드를 바꾸고 필요한 경우 기준 프레임으로 이동합니다
function setMode(next) {
  mode = next;
  if (next === 'correct' || next === 'feature') {
    video.pause();
    if (anchor) video.currentTime = anchor.time;
  }
  update();
  draw();
}

// 사용자 지정 작업에 영상 파일을 엽니다
function showFile(selectedFile) {
  request?.abort();
  busy = false;
  video.pause();
  if (url) URL.revokeObjectURL(url);
  file = selectedFile;
  url = URL.createObjectURL(file);
  zoom.clear();
  anchor = range = null;
  selected.clear();
  renderGroups();
  resetResult();
  mode = 'pick';
  builtUrl = null;
  strip.clear();
  $('custom-trim').hidden = true;
  video.src = url;
  video.hidden = canvas.hidden = false;
  $('custom-empty').hidden = true;
  $('custom-source-name').textContent = file.name;
  status('영상에서 기준 프레임을 찾고 대상을 선택하세요.');
  update();
}

const strip = createFilmstrip('custom', time => {
  video.pause();
  video.currentTime = time;
}, (start, end) => {
  range = {start, end};
  resetResult();
  update();
}, 15);
let builtUrl = null;
// 선택 영상의 필름스트립을 구성합니다
function buildFilm() {
  if (!range || workspace.hidden || builtUrl === url) return;
  builtUrl = url;
  const frames = strip.setup(video.duration, range);
  void videoThumbnails(strip, frames, url);
}
// 영상 정보 로드 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
video.addEventListener('loadedmetadata', () => {
  if (!file || video.src !== url || !Number.isFinite(video.duration)) return;
  range = {start: 0, end: Math.min(15, video.duration)};
  $('custom-trim').hidden = false;
  buildFilm();
  update();
  draw();
});
// 오류 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
video.addEventListener('error', () => {
  if (file) status('브라우저가 영상을 읽지 못했어요. MP4 또는 WebM으로 다시 시도해 주세요.', true);
});
// 재생 시작 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
video.addEventListener('play', () => { $('custom-play').textContent = '일시정지'; zoom.sync(); });
// 일시정지 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
video.addEventListener('pause', () => { $('custom-play').textContent = '재생'; zoom.sync(); });
// 영상 위치에 맞춰 재생 위치와 관절 표시를 새로 그립니다
function videoPositionChanged() {
  $('custom-time').value = video.currentTime.toFixed(2) + '초';
  strip.setCursor(video.currentTime);
  draw();
}
for (const name of ['timeupdate', 'seeked', 'loadeddata']) video.addEventListener(name, videoPositionChanged);
if (video.requestVideoFrameCallback) {
  // 현재 영상 프레임에 관절을 다시 그립니다
  const redraw = () => {
    videoPositionChanged();
    video.requestVideoFrameCallback(redraw);
  };
  video.requestVideoFrameCallback(redraw);
}

// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('custom-file').addEventListener('change', event => {
  const next = event.target.files[0];
  event.target.value = '';
  if (!next) return;
  loadingSample?.abort();
  $('custom-sample').value = '';
  $('custom-sample-source').hidden = true;
  showFile(next);
});
// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('custom-sample').addEventListener('change', async event => {
  loadingSample?.abort();
  const sample = event.target.value;
  const info = samplesFor(kind).find(entry => entry.file === sample);
  const sourceLink = $('custom-sample-source');
  sourceLink.hidden = !info?.url;
  if (!info) return;
  if (info.url) sourceLink.href = info.url;
  const controller = new AbortController();
  loadingSample = controller;
  try {
    const response = await fetch('/samples/' + sample, {signal: controller.signal});
    if (!response.ok) throw new Error('테스트 영상을 불러오지 못했어요.');
    const blob = await response.blob();
    const extension = sample.slice(sample.lastIndexOf('.'));
    if (!controller.signal.aborted) showFile(new File([blob], info.label + extension, {
      type: extension === '.webm' ? 'video/webm' : 'video/mp4',
    }));
  } catch (error) {
    if (!controller.signal.aborted) status(error.message, true);
  }
});
// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('custom-play').addEventListener('click', () => {
  if (video.paused) void video.play().catch(error => status(error.message, true));
  else video.pause();
});
for (const [id, direction] of [['custom-back', -1], ['custom-forward', 1]]) {
  // 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
  $(id).addEventListener('click', () => {
    video.pause();
    video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + direction / 30));
  });
}
for (const [key, button] of Object.entries(modes)) button.addEventListener('click', () => setMode(key));

// 지정한 관절들을 한 번에 선택하는 버튼을 만듭니다
function selectionButton(label, joints, group = null) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  if (group) button.setAttribute('aria-label', group + ' 선택');
  // 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
  button.addEventListener('click', () => {
    joints.forEach(joint => selected.add(joint));
    update();
    draw();
  });
  return button;
}

// 대상에 맞는 관절 목록과 선택 단축 버튼을 구성합니다
function renderGroups() {
  checkboxes.clear();
  names = kind === 'human' ? jointNames : kind === 'animal' ? animalNames :
    new Map((anchor?.points ?? []).map((_, index) => [index, anchor.names[index]]));
  const groups = kind === 'human' ? humanGroups : kind === 'animal' ? animalGroups :
    names.size ? [['물체 특징점', [...names.keys()]]] : [];
  const jointsGrid = $('custom-joints');
  jointsGrid.replaceChildren();
  for (const [name, joints] of groups) {
    const fieldset = document.createElement('fieldset');
    fieldset.className = 'joint-region' + (kind === 'object' ? ' is-object' : '');
    const title = document.createElement('legend');
    title.textContent = name;
    const items = document.createElement('div');
    items.className = 'joint-items';
    fieldset.append(title, items);
    for (const joint of joints) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.addEventListener('change', () => toggleJoint(joint));
      checkboxes.set(joint, input);
      if (kind !== 'object') {
        label.append(input, names.get(joint));
        items.append(label);
        continue;
      }
      const row = document.createElement('div');
      row.className = 'point-row';
      input.setAttribute('aria-label', names.get(joint) + ' 선택');
      const field = document.createElement('input');
      field.type = 'text';
      field.className = 'point-name';
      field.maxLength = 48;
      field.value = names.get(joint);
      field.setAttribute('aria-label', '특징점 ' + (joint + 1) + ' 이름');
      // 입력 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
      field.addEventListener('input', () => {
        const value = field.value.trim() || '특징점 ' + (joint + 1);
        anchor.names[joint] = value;
        names.set(joint, value);
        input.setAttribute('aria-label', value + ' 선택');
        draw();
      });
      // focus 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
      field.addEventListener('focus', () => { focusedJoint = joint; draw(); });
      const remove = document.createElement('button');
      remove.textContent = '×';
      remove.setAttribute('aria-label', '특징점 ' + (joint + 1) + ' 삭제');
      remove.addEventListener('click', () => removePoint(joint));
      row.append(input, field, remove);
      items.append(row);
    }
    if (joints.length > 1) fieldset.append(selectionButton('모두 선택', joints, name));
    jointsGrid.append(fieldset);
  }
  const presets = $('custom-group-presets');
  presets.replaceChildren();
  if (kind === 'human') presets.append(selectionButton('몸통 선택', [11,12,23,24]));
}

// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('custom-select-all').addEventListener('click', () => {
  for (const joint of checkboxes.keys()) selected.add(joint);
  update();
  draw();
});

// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('custom-clear-all').addEventListener('click', () => {
  selected.clear();
  update();
  draw();
});

// 대상 종류에 맞는 테스트 영상 선택지를 갱신합니다
function refreshSampleOptions() {
  loadingSample?.abort();
  $('custom-sample').replaceChildren(new Option('테스트 영상 선택', ''), ...samplesFor(kind).map(sample =>
    new Option(sample.label, sample.file)));
  $('custom-sample-source').hidden = true;
}

// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('custom-kind').addEventListener('change', event => {
  kind = event.target.value;
  refreshSampleOptions();
  anchor = null;
  focusedJoint = null;
  selected.clear();
  resetResult();
  renderGroups();
  setMode('pick');
  status(guide());
});
renderGroups();
refreshSampleOptions();

// 관절 하나의 선택 상태를 전환합니다
function toggleJoint(joint) {
  if (selected.has(joint)) selected.delete(joint);
  else selected.add(joint);
  update();
  draw();
}

// 캔버스에서 영상이 표시되는 영역을 계산합니다
function dimensions() {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height || !video.videoWidth || !video.videoHeight) return null;
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
  const w = video.videoWidth * scale, h = video.videoHeight * scale;
  return zoom.project({width, height, w, h, x: (width - w) / 2, y: (height - h) / 2});
}

let visibleStates = [];
// 현재 프레임에서 표시할 관절 또는 특징점을 찾습니다
function activePoints() {
  visibleStates = [];
  if (!anchor) return [];
  if (Math.abs(video.currentTime - anchor.time) < 0.035) {
    if (kind === 'animal') visibleStates = anchor.points.map((point, i) =>
      anchor.edits[i] ? 'manual' : point[2] >= 0.2 ? 'observed' : 'review');
    return anchor.points.map((point, index) => anchor.edits[index] ? [...anchor.edits[index], 1] : point);
  }
  if (!result) return [];
  const time = video.currentTime - result.range.start;
  if (time < -0.02 || time > result.data.duration + 0.02) return [];
  const list = result.data.image_samples;
  let low = 0, high = list.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (list[mid][0] < time) low = mid + 1;
    else high = mid;
  }
  const best = [list[low - 1], list[low]].filter(Boolean)
    .sort((a, b) => Math.abs(time - a[0]) - Math.abs(time - b[0]))[0];
  if (!best || Math.abs(time - best[0]) >= 0.10) return [];
  if (kind === 'animal') visibleStates = result.data.joint_states?.[best === list[low] ? low : low - 1] ?? [];
  return best[1];
}

// 영상 위에 관절과 연결선 및 선택 상태를 그립니다
function draw() {
  const box = dimensions();
  if (!box) return;
  const ratio = Math.min(devicePixelRatio, 2);
  const width = Math.round(box.width * ratio), height = Math.round(box.height * ratio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, box.width, box.height);
  if (regionDrag) {
    const {start, end} = regionDrag;
    const left = box.x + Math.min(start.x, end.x) * box.w;
    const top = box.y + Math.min(start.y, end.y) * box.h;
    const width = Math.abs(start.x - end.x) * box.w, height = Math.abs(start.y - end.y) * box.h;
    context.fillStyle = '#8cddf330';
    context.fillRect(left, top, width, height);
    context.strokeStyle = '#8cddf3';
    context.lineWidth = 2;
    context.strokeRect(left, top, width, height);
  }
  if (anchor?.outline?.length && Math.abs(video.currentTime - anchor.time) < 0.035) {
    context.beginPath();
    anchor.outline.forEach(([x, y], index) => {
      context[index ? 'lineTo' : 'moveTo'](box.x + x * box.w, box.y + y * box.h);
    });
    context.closePath();
    context.fillStyle = '#78e4d525';
    context.strokeStyle = '#78e4d5';
    context.lineWidth = 1.8;
    context.fill();
    context.stroke();
  }
  const points = activePoints().map(([x, y, confidence], i) =>
    confidence >= 0.2 || (visibleStates[i] === 'review' && x >= 0 && x <= 1 && y >= 0 && y <= 1) ? [box.x + x * box.w, box.y + y * box.h] : null);
  for (const [a, b] of (kind === 'human' ? jointLines : anchor?.edges ?? [])) {
    if (!points[a] || !points[b] || visibleStates[a] === 'review' || visibleStates[b] === 'review') continue;
    const active = selected.has(a) && selected.has(b);
    context.beginPath();
    context.moveTo(...points[a]);
    context.lineTo(...points[b]);
    context.lineWidth = 4;
    context.strokeStyle = '#131924d9';
    context.stroke();
    context.lineWidth = active ? 2.6 : 1.6;
    context.strokeStyle = active ? '#fff19d' : '#8cddf3';
    context.stroke();
  }
  if (pointGesture?.joint != null && pointGesture.moved && points[pointGesture.joint]) {
    const point = pointGesture.end;
    context.beginPath();
    context.moveTo(...points[pointGesture.joint]);
    context.lineTo(box.x + point.x * box.w, box.y + point.y * box.h);
    context.strokeStyle = '#fff19d';
    context.lineWidth = 2;
    context.stroke();
  }
  for (const [joint, label] of names) {
    const point = points[joint];
    if (!point) continue;
    const active = selected.has(joint);
    const corrected = Boolean(anchor?.edits[joint]);
    context.beginPath();
    context.arc(...point, focusedJoint === joint ? 6 : active ? 4.5 : 3.5, 0, Math.PI * 2);
    context.fillStyle = animalStates[visibleStates[joint]]?.[0] ?? (corrected ? '#edb7ff' : active ? '#fff19d' : '#b9efff');
    context.fill();
    context.strokeStyle = '#131924';
    context.lineWidth = 1.3;
    context.stroke();
    if (focusedJoint === joint) {
      context.font = '600 12px system-ui';
      context.fillStyle = '#222d3a';
      context.fillRect(Math.min(box.width - 90, point[0] + 8), Math.max(0, point[1] - 21), 88, 17);
      context.fillStyle = '#fff19d';
      context.fillText(label, Math.min(box.width - 86, point[0] + 12), Math.max(12, point[1] - 8));
    }
  }
}

// 포인터 좌표를 영상 내부 좌표로 변환합니다
function eventPoint(event) {
  const bounds = canvas.getBoundingClientRect(), box = dimensions();
  if (!box) return null;
  const x = (event.clientX - bounds.left - box.x) / box.w;
  const y = (event.clientY - bounds.top - box.y) / box.h;
  return {x, y, box};
}
// 포인터에 가장 가까운 관절을 찾습니다
function closestJoint(point) {
  const points = activePoints();
  let nearest = null, distance = 15;
  for (const joint of names.keys()) {
    const value = points[joint];
    if (!value || value[2] < 0.2) continue;
    const delta = Math.hypot((point.x - value[0]) * point.box.w, (point.y - value[1]) * point.box.h);
    if (delta < distance) {
      nearest = joint;
      distance = delta;
    }
  }
  return nearest;
}
// 값을 지정한 범위로 제한합니다
const clamp = value => Math.min(1, Math.max(0, value));

// 선택한 대상의 기준 관절 또는 특징점을 서버에서 가져옵니다
async function selectTarget(point, region = null) {
  video.pause();
  const time = video.currentTime;
  const input = file;
  const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
  const frame = document.createElement('canvas');
  frame.width = Math.round(video.videoWidth * scale);
  frame.height = Math.round(video.videoHeight * scale);
  frame.getContext('2d').drawImage(video, 0, 0, frame.width, frame.height);
  const controller = new AbortController();
  request = controller;
  if (kind === 'animal') animalSearch = controller;
  busy = true;
  status(kindLabel() + '의 추적점을 찾는 중이에요.');
  update();
  try {
    const blob = await new Promise(resolve => frame.toBlob(resolve, 'image/jpeg', 0.9));
    if (!blob) throw new Error('이 프레임을 읽지 못했어요.');
    const data = new FormData();
    data.append('frame', blob, 'frame.jpg');
    data.append('x', String(point.x));
    data.append('y', String(point.y));
    data.append('kind', kind);
    if (region) data.append('region', region.join(','));
    const response = await fetch('/api/custom/pose', {method: 'POST', body: data, signal: controller.signal});
    const body = await response.json();
    if (!response.ok) throw new Error(body.detail);
    if (input !== file) return;
    anchor = {time, prompt: [point.x, point.y], region: body.region ?? region, points: body.points, edges: body.edges ?? [], outline: body.outline, edits: {},
      names: body.points.map((_, index) => '특징점 ' + (index + 1)), nextName: body.points.length + 1};
    resetResult();
    focusedJoint = null;
    if (kind === 'object') selected.clear();
    renderGroups();
    setMode('correct');
    status(body.outline ? '클릭한 물체의 윤곽과 특징점을 찾았어요. 점을 고치거나 내보낼 점을 선택하세요.' :
      kindLabel() + '의 추적점을 찾았어요. 위치를 고치거나 내보낼 점을 선택하세요.');
  } catch (error) {
    if (!controller.signal.aborted) status(error.message, true);
  } finally {
    if (animalSearch === controller) animalSearch = null;
    if (request === controller) {
      busy = false;
      update();
      draw();
    }
  }
}

// 기준 프레임의 관절 위치를 수정합니다
function editPoint(joint, x, y) {
  anchor.edits[joint] = [clamp(x), clamp(y)];
  resetResult();
  update();
  draw();
}
// 물체에 사용자 특징점을 추가합니다
function addPoint(point) {
  if (!anchor) anchor = {time: video.currentTime, points: [], edits: {}, edges: [], names: [], nextName: 1};
  if (anchor.points.length >= 33) {
    status('특징점은 최대 33개까지 추가할 수 있어요.', true);
    return;
  }
  const index = anchor.points.length;
  anchor.points.push([point.x, point.y, 1]);
  anchor.names.push('특징점 ' + anchor.nextName++);
  selected.add(index);
  focusedJoint = index;
  resetResult();
  renderGroups();
  update();
  draw();
  status('특징점을 추가했어요. 오른쪽 목록에서 이름을 바꿀 수 있어요.');
}

// 물체 특징점과 이어진 연결을 삭제합니다
function removePoint(index) {
  if (!anchor || busy || kind !== 'object' || !anchor.points[index]) return;
  anchor.points.splice(index, 1);
  anchor.names.splice(index, 1);
  // 특징점 삭제에 따라 인덱스를 이동합니다
  const shift = value => value > index ? value - 1 : value;
  anchor.edges = anchor.edges.filter(edge => !edge.includes(index)).map(edge => edge.map(shift));
  anchor.edits = Object.fromEntries(Object.entries(anchor.edits).filter(([key]) => Number(key) !== index)
    .map(([key, value]) => [shift(Number(key)), value]));
  const keep = [...selected].filter(value => value !== index).map(shift);
  selected.clear();
  keep.forEach(value => selected.add(value));
  focusedJoint = null;
  resetResult();
  renderGroups();
  update();
  draw();
}

// 두 물체 특징점 사이에 연결을 만듭니다
function connectPoints(first, last) {
  const existing = anchor.edges.findIndex(edge => edge.includes(first) && edge.includes(last));
  if (existing >= 0) anchor.edges.splice(existing, 1);
  else anchor.edges.push([first, last]);
  status(existing >= 0 ? '두 점의 연결을 해제했어요.' : '두 점을 연결했어요.');
}

// contextmenu 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
canvas.addEventListener('contextmenu', event => {
  if (mode !== 'feature' || kind !== 'object' || video.seeking || busy || !anchor ||
      Math.abs(video.currentTime - anchor.time) >= 0.035) return;
  event.preventDefault();
  const point = eventPoint(event);
  const joint = point ? closestJoint(point) : null;
  if (joint !== null) removePoint(joint);
});

// 포인터 누르기 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
canvas.addEventListener('pointerdown', event => {
  if (zoom.beginPan(event)) return;

  if (event.button !== 0 || busy || !range || video.seeking) return;
  const point = eventPoint(event);
  if (!point || point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return;
  if (mode === 'feature') {
    video.pause();
    if (anchor && Math.abs(video.currentTime - anchor.time) >= 0.035) {
      video.currentTime = anchor.time;
      status('특징점을 편집할 기준 프레임으로 돌아왔어요.');
      return;
    }
    const joint = closestJoint(point);
    pointGesture = {pointer: event.pointerId, startX: event.clientX, startY: event.clientY, joint, end: point, moved: false};
    focusedJoint = joint;
    canvas.setPointerCapture(event.pointerId);
    draw();
    return;
  }
  if (mode === 'pick') {
    if (kind === 'human') void selectTarget(point);
    else {
      video.pause();
      regionDrag = {pointer: event.pointerId, start: point, end: point};
      canvas.setPointerCapture(event.pointerId);
      draw();
    }
    return;
  }
  if (mode === 'correct' && Math.abs(video.currentTime - anchor.time) >= 0.035) {
    setMode('correct');
    return;
  }
  const joint = closestJoint(point);
  if (joint === null) return;
  focusedJoint = joint;
  if (mode === 'joints') {
    toggleJoint(joint);
    return;
  }
  const original = activePoints()[joint];
  drag = {joint, pointer: event.pointerId, x: original[0] - point.x, y: original[1] - point.y};
  canvas.setPointerCapture(event.pointerId);
  draw();
});
// 포인터 이동 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
canvas.addEventListener('pointermove', event => {
  if (zoom.movePan(event)) return;
  if (pointGesture?.pointer === event.pointerId) {
    const point = eventPoint(event);
    if (point) pointGesture.end = point;
    pointGesture.moved ||= Math.hypot(event.clientX - pointGesture.startX, event.clientY - pointGesture.startY) > 5;
    draw();
    return;
  }
  if (regionDrag?.pointer === event.pointerId) {
    const current = eventPoint(event);
    if (current) {
      regionDrag.end = {x: clamp(current.x), y: clamp(current.y)};
      draw();
    }
    return;
  }
  if (drag?.pointer !== event.pointerId) return;
  const point = eventPoint(event);
  if (point) editPoint(drag.joint, point.x + drag.x, point.y + drag.y);
});
// 포인터 놓기 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
canvas.addEventListener('pointerup', event => {
  if (zoom.endPan(event)) return;
  if (pointGesture?.pointer === event.pointerId) {
    const {joint, moved} = pointGesture;
    pointGesture = null;
    const point = eventPoint(event);
    const inside = point && point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1;
    if (inside && moved && joint !== null) {
      const other = closestJoint(point);
      if (other !== null && joint !== other) connectPoints(joint, other);
    } else if (inside && !moved && joint === null) {
      addPoint(point);
    }
    draw();
    return;
  }
  if (regionDrag?.pointer !== event.pointerId) return;
  const {start, end} = regionDrag;
  regionDrag = null;
  const region = [Math.min(start.x,end.x), Math.min(start.y,end.y), Math.max(start.x,end.x), Math.max(start.y,end.y)];
  draw();
  if (Math.abs(end.x - start.x) < 0.02 || Math.abs(end.y - start.y) < 0.02) {
    void selectTarget(start);
    return;
  }
  void selectTarget({x: (start.x + end.x) / 2, y: (start.y + end.y) / 2}, region);
});
// lostpointercapture 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
canvas.addEventListener('lostpointercapture', event => { zoom.endPan(event); drag = regionDrag = pointGesture = null; draw(); });
// 키 입력 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
canvas.addEventListener('keydown', event => {
  if (mode !== 'correct' || focusedJoint === null || !anchor || Math.abs(video.currentTime-anchor.time) >= 0.035) return;
  const shift = {ArrowLeft: [-1,0], ArrowRight: [1,0], ArrowUp: [0,-1], ArrowDown: [0,1]}[event.key];
  if (!shift) return;
  const box = dimensions();
  if (!box) return;
  event.preventDefault();
  const [x,y] = activePoints()[focusedJoint];
  const step = event.shiftKey ? 5 : 1;
  editPoint(focusedJoint, x + shift[0] * step / box.w, y + shift[1] * step / box.h);
});
new ResizeObserver(draw).observe(canvas);
// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('custom-reset').addEventListener('click', () => {
  if (!anchor) return;
  anchor.edits = {};
  resetResult();
  setMode('correct');
});

// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('custom-extract').addEventListener('click', async () => {
  if (!anchor || !range || !selected.size || busy) return;
  if (file.size > 100 * 1024 * 1024) {
    status('100MB 이하의 영상을 사용해 주세요.', true);
    return;
  }
  video.pause();
  const input = file;
  const currentRange = range;
  const seed = anchor;
  const controller = new AbortController();
  request = controller;
  extraction = controller;
  busy = true;
  update();
  status('선택한 ' + kindLabel() + '의 기준 프레임 앞뒤를 추적하는 중이에요.');
  try {
    const form = new FormData();
    form.append('video', input);
    form.append('settings', JSON.stringify({
      ...currentRange, kind, anchor_time: seed.time, anchor: seed.points, edits: seed.edits, region: seed.region, prompt: seed.prompt,
    }));
    const response = await fetch('/api/custom/extract', {method: 'POST', body: form, signal: controller.signal});
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail);
    if (input !== file || seed !== anchor || currentRange !== range) return;
    result = {data, range: currentRange, input, selected, kind};
    status(data.tracked < data.samples.length
      ? '추적이 끊긴 프레임은 좌표를 비워 뒀어요. 결과를 영상 위에서 확인할 수 있어요.'
      : kind === 'human' ? '선택 관절을 추출했어요. 영상 위에서 확인하거나 캐릭터에 적용할 수 있어요.' :
        (data.sam_frames ? 'SAM으로 대상 영역을 추적하고 2D 점을 추출했어요.' : '2D 점을 추출했어요. 이번 영상에는 SAM 마스크가 적용되지 않았어요.'));
  } catch (error) {
    if (!controller.signal.aborted) status(error.message, true);
  } finally {
    if (extraction === controller) extraction = null;
    if (request === controller) {
      busy = false;
      update();
      draw();
    }
  }
});

// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('custom-save').addEventListener('click', () => {
  if (!result || !selected.size) return;
  const joints = [...selected].sort((a,b) => a-b);
  const data = result.data;
  // 저장할 수 있는 관절 좌표를 확인합니다
  const valid = point => point?.at(-1) >= 0.5 ? point : null;
  const json = {
    target_kind: result.kind, source_start: result.range.start, duration: data.duration,
    coordinate_systems: {image: 'normalized x, y, confidence',
      ...(result.kind === 'human' ? {pose: 'hip-relative x, y-up, z, confidence'} : {})},
    joints: joints.map(index => ({index, name: names.get(index)})),
    ...(result.kind === 'object' ? {connections: anchor.edges.filter(edge => edge.every(index => selected.has(index)))} : {}),
    frames: data.samples.map(([time, points], index) => ({
      ...(result.kind === 'animal' ? {states: joints.map(j => data.joint_states?.[index]?.[j] ?? null)} : {}),
      time, image: joints.map(joint => valid(data.image_samples[index][1][joint])),
      ...(result.kind === 'human' ? {pose: joints.map(joint => valid(points[joint]))} : {}),
    })),
  };
  const temporary = URL.createObjectURL(new Blob([JSON.stringify(json, null, 2)], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = temporary;
  link.download = result.kind === 'object' ? 'object-points.json' : 'selected-joints.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(temporary), 1000);
});

// 사용자 지정 모션을 캐릭터에 적용하는 동작을 연결합니다
export function mountCustomWorkspace(apply) {
  // 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
  $('custom-apply').addEventListener('click', async () => {
    if (!result || !selected.size || kind !== 'human') return;
    try {
      await apply({...result, selected: new Set(selected)}, () => switchTab(0));
    } catch (error) {
      switchTab(1);
      status(error.message, true);
    }
  });
  update();
}
