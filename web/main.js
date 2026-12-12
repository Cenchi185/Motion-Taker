import {createRecorder, finalizeRecording} from './recording.js';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import { roles, findBone, validMapping as isValidMapping, makeClip } from './retarget.js';

import { createFilmstrip, drawThumbnail, videoThumbnails } from './filmstrip.js';

import { makeOverlay } from './skeleton-overlay.js';

import { makeRigPreview } from './rig-preview.js';

import { sourceJoints } from './joint-correspondence.js';

import { fitVideoProjection } from './video-projection.js';

import { smoothRotationTracks } from './motion-smoothing.js';

import { addHandMotion } from './hand-retarget.js';

import { addVerticalMotion } from './vertical-motion.js';

import { mountCustomWorkspace } from './custom-workspace.js?v=compare';
import { makePartialClip } from './partial-clip.js';

// ID로 화면 요소를 찾습니다
const $ = (id) => document.getElementById(id);
const video = $('video');
const viewport = $('viewport');
const updateOverlay = makeOverlay($('skeleton-overlay'), video, $('overlay-toggle'));
const updateFittedOverlay = makeOverlay($('fitted-overlay'), video, $('fitted-toggle'), {
  line: '#73daf7', dot: '#a9eaff', lineWidth: 1.7,
});
const defaultModel = 'QuaterniusBase.glb';
let modelSample = defaultModel;
let analysis = null, motionMethod = 'direction';
const motionMethods = ['direction', 'fit', 'projection'];
const loader = new GLTFLoader();
const scene = new THREE.Scene();
scene.background = new THREE.Color('#121721');
const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000);
const renderer = new THREE.WebGLRenderer({antialias: true});
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
viewport.prepend(renderer.domElement);
const rigPreview = makeRigPreview(viewport, camera, $('rig-overlay'));
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
scene.add(new THREE.HemisphereLight(0xe8f2ff, 0x526377, 2.2));
const light = new THREE.DirectionalLight(0xffffff, 2);
light.position.set(2, 4, 5);
scene.add(light);
const grid = new THREE.GridHelper(10, 32, 0x475466, 0x283442);
scene.add(grid);

let rig, bones = [], modelRequest = 0;
let assignedBones = {}, mappedBones = new Set(), activeRole = 'hips';
let restBonePositions = new Map();
const lengthFrom = new THREE.Vector3(), lengthTo = new THREE.Vector3();
let source, sourceUrl, stream, recorder, recordTimer, clip, mixer, action;
let busy = false, loadingModel = false;
let outputRange = null, inputRange = null, recordedSeconds = null;
let pairedPlayback = false, time = 0;
let boundaryTimer = null;
let sampleRequest = null;
const testVideos = {
  'jumping-jacks.mp4': ['팔벌려뛰기.mp4', 'https://www.pexels.com/video/woman-doing-jumping-jacks-5025960/'],
  'squats.mp4': ['스쿼트.mp4', 'https://www.pexels.com/video/man-doing-squats-with-kettlebells-5547221/'],
  'arm-stretch.mp4': ['팔 스트레칭.mp4', 'https://www.pexels.com/video/standing-woman-stretching-arms-6446265/'],
};
let aligned = null;

// 전신 모션의 안내나 오류를 표시합니다
function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}

// 폼에서 선택한 역할별 뼈 매핑을 읽습니다
function mapping() {
  return {...assignedBones};
}

// 선택한 뼈가 현재 리그에 유효한지 검사합니다
function validMapping() {
  return isValidMapping(mapping());
}

const maxInterval = 15;
let rangeVersion = 0;
const inputFilm = createFilmstrip('input', position => {
  video.pause();
  video.currentTime = position;
}, (start, end) => {
  inputRange = {start, end};
  rangeChanged();
}, maxInterval);
const outputFilm = createFilmstrip('output', position => {
  if (!clip) return;
  pauseTogether();
  seekTogether(position);
}, (start, end) => {
  outputRange = {start, end};
  updateOutputRange();
});

// 영상의 현재 추출 구간을 반환합니다
function getRange() {
  return inputRange;
}

// 추출 구간 변경을 반영하고 결과 유효성을 갱신합니다
function rangeChanged() {
  rangeVersion++;
  if (busy) status('추출 구간이 바뀌었어요. 현재 분석이 끝나면 다시 추출할 수 있어요.');
  const range = getRange();
  $('trim-duration').textContent = range ? rangeLabel(range) : '';
  updateButtons();
}

// 선택 구간을 표시 문자열로 바꿉니다
function rangeLabel({start, end}) {
  return start.toFixed(2) + '–' + end.toFixed(2) + '초';
}

// 출력 클립의 선택 구간을 갱신합니다
function updateOutputRange() {
  $('clip-range').textContent = outputRange ? '저장 구간 ' + rangeLabel(outputRange) : '';
}

// 영상 정보 로드 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
video.addEventListener('loadedmetadata', () => {
  if (!source || video.src !== sourceUrl) return;
  const duration = Number.isFinite(video.duration) ? video.duration : recordedSeconds;
  if (!(duration > 0)) {
    status('영상 길이를 읽을 수 없어요. MP4 또는 WebM으로 다시 저장해 주세요.', true);
    return;
  }
  const frames = inputFilm.setup(duration);
  inputRange = {start: 0, end: Math.min(duration, maxInterval)};
  rangeChanged();
  void videoThumbnails(inputFilm, frames, sourceUrl);
});
video.addEventListener('timeupdate', () => inputFilm.setCursor(video.currentTime));
video.addEventListener('seeking', () => inputFilm.setCursor(video.currentTime));
// 오류 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
video.addEventListener('error', () => {
  if (source) status('이 브라우저에서 영상을 읽을 수 없어요. MP4 또는 WebM으로 다시 저장해 주세요.', true);
});

// 입력과 분석 상태에 맞춰 조작 버튼을 갱신합니다
function updateButtons() {
  $('extract').disabled = !source || !getRange() || !validMapping() || busy || loadingModel;
  $('extract').firstChild.textContent = busy ? '추출 중 ' : '모션 추출 ';
  $('play').disabled = $('save').disabled = !clip;
  $('hand-toggle').disabled = busy;
  $('vertical-toggle').disabled = busy;
  $('overlay-toggle').disabled = !detectionForSource();
}

// 재생 시간을 화면에 표시할 형태로 바꿉니다
function formatTime() {
  outputFilm.setCursor(time);
  $('time').value = time.toFixed(2) + ' / ' + (clip?.duration ?? 0).toFixed(2) + '초';
}

// 재생 상태에 따라 함께 재생 버튼을 갱신합니다
function updatePlayLabel() {
  $('play').textContent = video.paused ? '함께 재생' : '일시정지';
}

// 원본 영상과 모션을 함께 일시정지합니다
function pauseTogether() {
  pairedPlayback = false;
  clearTimeout(boundaryTimer);
  video.pause();
  updatePlayLabel();
}

// 영상과 모션을 같은 시간 위치로 이동합니다
function seekTogether(position) {
  if (!aligned) return;
  setTime(position);
  video.currentTime = aligned.start + time;
}

// 선택 구간 안에서 영상과 캐릭터를 함께 재생합니다
async function playTogether() {
  if (!clip || !aligned) return;
  const sourceTime = video.currentTime - aligned.start;
  if (sourceTime < outputRange.start - 0.001 || sourceTime >= outputRange.end - 0.001) {
    seekTogether(outputRange.start);
  }
  const session = aligned;
  pairedPlayback = true;
  try {
    await video.play();
    scheduleBoundary();
  } catch (error) {
    if (aligned === session && pairedPlayback) {
      pairedPlayback = false;
      if (error.name !== 'AbortError') {
        status('자동 재생이 시작되지 않았어요. 함께 재생 버튼을 눌러 주세요.');
      }
    }
  }
}

// 재생 중 선택 구간의 끝을 처리합니다
function enforceBoundary() {
  if (!pairedPlayback || !aligned || !outputRange || video.paused || video.seeking) return false;
  const end = aligned.start + outputRange.end;
  if (video.currentTime < end - 0.006) return false;
  pauseTogether();
  seekTogether(outputRange.end);
  return true;
}

// 선택 구간 끝에서 재생을 제어할 확인 작업을 예약합니다
function scheduleBoundary() {
  clearTimeout(boundaryTimer);
  if (!pairedPlayback || !aligned || !outputRange || video.paused || video.seeking) return;
  if (enforceBoundary()) return;
  const seconds = (aligned.start + outputRange.end - video.currentTime) / Math.max(video.playbackRate, 0.1);
  boundaryTimer = setTimeout(scheduleBoundary, Math.max(12, seconds * 1000));
}

// 재생 시작 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
video.addEventListener('play', () => {
  if (aligned && outputRange) {
    const position = video.currentTime - aligned.start;
    if (position >= outputRange.start - 0.006 && position < outputRange.end - 0.006) pairedPlayback = true;
  }
  updatePlayLabel();
});
// 일시정지 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
video.addEventListener('pause', () => {
  if (video.paused) {
    pairedPlayback = false;
    clearTimeout(boundaryTimer);
  }
  updatePlayLabel();
});
video.addEventListener('ended', pauseTogether);
for (const event of ['playing', 'seeked', 'ratechange']) video.addEventListener(event, scheduleBoundary);
video.addEventListener('timeupdate', enforceBoundary);

// 현재 영상에 해당하는 관절 추출 결과를 찾습니다
function detectionForSource() {
  return analysis?.input === source && analysis?.data.image_samples?.length ? analysis : null;
}

// 원본 영상 재생 시간에 맞춰 캐릭터와 관절 표시를 동기화합니다
function followVideo() {
  const detection = detectionForSource();
  const detectionTime = detection ? video.currentTime - detection.range.start : -1;
  const visibleTime = detectionTime >= -0.001 && detectionTime <= (detection?.data.duration ?? 0) + 0.001
    ? detectionTime : null;
  updateOverlay(detection?.data.image_samples, visibleTime, $('mapping').open ? sourceJoints[activeRole] : null);
  if (!clip || !aligned) return;
  const position = video.currentTime - aligned.start;
  if (enforceBoundary()) return;
  const target = THREE.MathUtils.clamp(position, 0, clip.duration);
  if (Math.abs(time - target) > 0.0001) setTime(target);
  const overlayTime = position >= -0.001 && position <= clip.duration + 0.001 ? target : null;
  updateFittedOverlay(aligned.projection?.samples, overlayTime, null, aligned.projection?.edges);
}

// 현재 캐릭터 애니메이션을 초기화합니다
function clearClip() {
  if (aligned) pauseTogether();
  aligned = null;
  $('fitted-control').hidden = true;
  updateFittedOverlay(null, null);
  mixer?.stopAllAction();
  if (clip) mixer?.uncacheClip(clip);
  clip = mixer = action = null;
  time = 0;
  $('clip-name').textContent = '추출 결과 대기 중';
  outputFilm.clear();
  outputRange = null;
  $('clip-film').hidden = true;
  updateOutputRange();
  formatTime();
  updateButtons();
}

// 캐릭터 애니메이션 재생 위치를 적용합니다
function setTime(value) {
  time = THREE.MathUtils.clamp(value, 0, clip.duration);
  action.enabled = true;
  action.paused = false;
  action.play();
  mixer.setTime(time);
  formatTime();
}

new ResizeObserver(() => {
  if (!viewport.clientWidth || !viewport.clientHeight) return;
  renderer.setSize(viewport.clientWidth, viewport.clientHeight, false);
  camera.aspect = viewport.clientWidth / viewport.clientHeight;
  camera.updateProjectionMatrix();
}).observe(viewport);

renderer.setAnimationLoop(() => {
  followVideo();
  controls.update();
  renderer.render(scene, camera);
  rigPreview.draw({
    enabled: $('rig-toggle').checked,
    mapped: mappedBones,
    selected: $('mapping').open ? assignedBones[activeRole] : null,
    label: $('mapping').open ? roles[activeRole][0] : '',
  });
  if ($('mapping').open) updateBoneLength();
});

const roleGroups = [
  ['몸통', [['hips', '골반'], ['chest', '가슴'], ['neck', '목'], ['head', '머리']]],
  ['왼팔', [['leftUpper', '위팔'], ['leftLower', '아래팔'], ['leftHand', '손']]],
  ['오른팔', [['rightUpper', '위팔'], ['rightLower', '아래팔'], ['rightHand', '손']]],
  ['왼다리', [['leftThigh', '허벅지'], ['leftShin', '종아리'], ['leftFoot', '발'], ['leftToe', '발끝']]],
  ['오른다리', [['rightThigh', '허벅지'], ['rightShin', '종아리'], ['rightFoot', '발'], ['rightToe', '발끝']]],
];
const requiredRoles = Object.keys(roles).filter(role => !['neck', 'head', 'leftToe', 'rightToe'].includes(role));
const roleButtons = new Map();

// 뼈 역할 선택 버튼을 구성합니다
function mountRoleButtons() {
  for (const [label, group] of roleGroups) {
    const row = document.createElement('div');
    const title = document.createElement('span');
    const items = document.createElement('div');
    row.className = 'mapping-group';
    title.textContent = label;
    row.append(title, items);
    for (const [role, shortLabel] of group) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'mapping-role';
      button.textContent = shortLabel;
      button.setAttribute('aria-label', roles[role][0]);
      // 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
      button.addEventListener('click', () => {
        activeRole = role;
        $('rig-toggle').checked = true;
        if (aligned) $('overlay-toggle').checked = true;
        renderMapping();
      });
      roleButtons.set(role, button);
      items.append(button);
    }
    $('mapping-roles').append(row);
  }
}

// 뼈 길이 표시를 갱신합니다
function updateBoneLength() {
  const childRole = sourceJoints[activeRole].child;
  const from = assignedBones[activeRole], to = assignedBones[childRole];
  const restFrom = restBonePositions.get(from), restTo = restBonePositions.get(to);
  const base = restFrom && restTo ? restFrom.distanceTo(restTo) : 0;
  const el = $('joint-length');
  el.hidden = base < 1e-8;
  if (el.hidden) return;
  from.getWorldPosition(lengthFrom);
  to.getWorldPosition(lengthTo);
  const percent = (100 * lengthFrom.distanceTo(lengthTo) / base).toFixed(1);
  const description = '캐릭터 ' + roles[activeRole][0] + '–' + roles[childRole][0] +
    ' 관절 간 거리 · 기본 자세 대비 ' + percent + '%';
  if (el.textContent !== description) el.textContent = description;
}

// 현재 뼈 매핑 상태를 화면에 표시합니다
function renderMapping() {
  mappedBones = new Set(Object.values(assignedBones).filter(Boolean));
  const count = requiredRoles.filter(role => assignedBones[role]).length;
  $('mapping-count').textContent = validMapping() ? '전신 연결됨' : '필수 ' + count + '/' + requiredRoles.length;
  $('mapping-label').textContent = roles[activeRole][0];
  const chosen = assignedBones[activeRole];
  $('joint-match').textContent = '영상 ' + sourceJoints[activeRole].label + ' → 캐릭터 ' +
    (chosen ? chosen.name || '이름 없는 뼈' : '미지정');
  updateBoneLength();
  const feedback = $('mapping-feedback');
  for (const [role, button] of roleButtons) {
    const value = assignedBones[role];
    button.setAttribute('aria-pressed', String(role === activeRole));
    button.dataset.assigned = String(Boolean(value));
    button.title = value?.name || (value ? '이름 없는 뼈' : '미지정');
  }
  const index = bones.indexOf(assignedBones[activeRole]);
  $('mapping-bone').value = index < 0 ? '' : String(index);
  const incomplete = count < requiredRoles.length;
  feedback.textContent = incomplete ? '필수 부위를 모두 연결하면 모션을 추출할 수 있어요.' :
    validMapping() ? '골반·가슴과 양팔·양다리 연결을 확인했어요.' :
    '선택한 뼈의 순서를 확인해 주세요. 예를 들어 허벅지 → 종아리 → 발 순으로 연결돼야 해요.';
  feedback.classList.toggle('error', !incomplete && !validMapping());
}

// 리그의 뼈 목록과 자동 매핑 후보를 채웁니다
function fillMapping() {
  rigPreview.setBones(bones);
  restBonePositions = new Map(bones.map(bone => [bone, bone.getWorldPosition(new THREE.Vector3())]));
  assignedBones = Object.fromEntries(Object.keys(roles).map(role => [role, findBone(bones, role)]));
  activeRole = requiredRoles.find(role => !assignedBones[role]) || 'hips';
  $('mapping-bone').replaceChildren(new Option('뼈 선택', ''), ...bones.map((bone, index) =>
    new Option(bone.name || '뼈 ' + (index + 1), String(index))));
  $('mapping').open = bones.length > 0 && !validMapping();
  if ($('mapping').open) $('rig-toggle').checked = true;
  renderMapping();
}

// 선택한 캐릭터 뼈를 현재 역할에 지정합니다
function assignBone(bone) {
  const collision = bone && Object.keys(roles).find(role => role !== activeRole && assignedBones[role] === bone);
  if (collision) {
    $('mapping-bone').value = bones.includes(assignedBones[activeRole]) ? String(bones.indexOf(assignedBones[activeRole])) : '';
    $('mapping-feedback').textContent = '이 뼈는 ' + roles[collision][0] + '에 이미 연결돼 있어요.';
    $('mapping-feedback').classList.add('error');
    return;
  }
  if (assignedBones[activeRole] === bone) return;
  clearClip();
  assignedBones[activeRole] = bone;
  renderMapping();
  updateButtons();
  status(bone ? roles[activeRole][0] + '에 ' + (bone.name || '선택한 뼈') + '을 연결했어요.' : '뼈 연결을 해제했어요.');
}

mountRoleButtons();
renderMapping();
// toggle 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('mapping').addEventListener('toggle', () => {
  if ($('mapping').open) {
    $('rig-toggle').checked = true;
    if (aligned) $('overlay-toggle').checked = true;
  }
});
// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('mapping-bone').addEventListener('change', event => {
  assignBone(event.target.value === '' ? undefined : bones[Number(event.target.value)]);
});

let pointerOrigin = null;
// 포인터 누르기 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
renderer.domElement.addEventListener('pointerdown', event => {
  if (event.button === 0) pointerOrigin = {id: event.pointerId, x: event.clientX, y: event.clientY};
});
// 포인터 조작 취소 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
renderer.domElement.addEventListener('pointercancel', () => { pointerOrigin = null; });
// 포인터 놓기 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
renderer.domElement.addEventListener('pointerup', event => {
  const origin = pointerOrigin;
  pointerOrigin = null;
  if (!origin || origin.id !== event.pointerId || !$('mapping').open || !$('rig-toggle').checked ||
      Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 5) return;
  const hit = rigPreview.pick(event.clientX, event.clientY);
  if (hit) assignBone(hit);
});

// 이전 3D 모델과 사용 자원을 정리합니다
function disposeModel(model) {
  model.traverse(node => {
    if (!node.isMesh) return;
    node.geometry.dispose();
    for (const material of [node.material].flat()) {
      Object.values(material).filter(value => value?.isTexture).forEach(texture => texture.dispose());
      material.dispose();
    }
    node.skeleton?.dispose();
  });
}

// GLB 캐릭터를 로드하고 미리보기를 맞춥니다
async function loadModel(url, name, sample = '') {
  const request = ++modelRequest;
  loadingModel = true;
  updateButtons();
  try {
    const {scene: model} = await loader.loadAsync(url);
    if (request !== modelRequest) {
      disposeModel(model);
      return;
    }
    const modelBones = new Set();
    model.traverse(node => {
      if (node.isSkinnedMesh) node.skeleton.bones.forEach(bone => modelBones.add(bone));
    });
    if (!modelBones.size) {
      disposeModel(model);
      throw new Error('뼈대가 연결된 캐릭터 GLB를 선택해 주세요.');
    }
    const group = new THREE.Group();
    group.add(model);
    group.updateMatrixWorld(true);
    const modelBonesArray = [...modelBones];
    const right = findBone(modelBonesArray, 'rightUpper');
    const left = findBone(modelBonesArray, 'leftUpper');
    if (right && left) {
      const rightward = right.getWorldPosition(new THREE.Vector3()).sub(left.getWorldPosition(new THREE.Vector3()));
      group.rotation.y = Math.atan2(-rightward.z, -rightward.x);
    }
    group.updateMatrixWorld(true);
    const bounds = new THREE.Box3().setFromObject(group);
    if (bounds.isEmpty()) throw new Error('캐릭터의 표시 영역을 계산할 수 없어요.');
    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    group.position.set(-center.x, -bounds.min.y, -center.z);
    clearClip();
    if (rig) {
      scene.remove(rig);
      disposeModel(rig);
    }
    rig = group;
    bones = modelBonesArray;
    scene.add(rig);
    const extent = Math.max(size.x, size.y, size.z);
    controls.target.set(0, size.y * 0.49, 0);
    camera.position.set(extent * 0.16, size.y * 0.65, extent * 2.15);
    controls.minDistance = extent * 0.3;
    controls.maxDistance = extent * 7;
    grid.scale.setScalar(extent * 0.55);
    controls.update();
    fillMapping();
    $('model-name').textContent = name;
    modelSample = sample;
    $('model-sample').value = sample;
    if ((analysisAvailable() || (analysis?.partial && analysis.input === source)) && validMapping()) {
      applyAnalysis(analysis, {autoplay: false});
    } else if (sample !== defaultModel) {
      status(validMapping() ? '캐릭터를 교체했어요.' : '골반, 가슴, 양팔과 양다리 뼈를 지정해 주세요.');
    }
  } catch (error) {
    if (request === modelRequest) {
      $('model-sample').value = modelSample;
      status(error.message || '캐릭터를 불러오지 못했어요.', true);
    }
  } finally {
    if (request === modelRequest) {
      loadingModel = false;
      updateButtons();
    }
  }
}

// 선택한 테스트 영상을 열고 출처를 반영합니다
function openSample(file = defaultModel) {
  return loadModel('/models/' + file, file, file);
}

// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('model-sample').addEventListener('change', event => {
  const file = event.target.value;
  if (file) void openSample(file);
});
// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('model-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const url = URL.createObjectURL(file);
  try { await loadModel(url, file.name); }
  finally { URL.revokeObjectURL(url); }
});

// 카메라 스트림과 녹화를 정리합니다
function stopCamera() {
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  video.srcObject = null;
  $('camera').textContent = '웹캠 켜기';
  $('record').hidden = true;
}

// 입력 영상을 바꾸고 추출 및 미리보기 상태를 초기화합니다
function showSource(file, recordingDuration = null, sample = '') {
  stopCamera();
  if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  source = file;
  $('video-sample').value = sample;
  const sourceLink = $('sample-source');
  sourceLink.hidden = !sample;
  if (sample) sourceLink.href = testVideos[sample][1];
  analysis = null;
  recordedSeconds = recordingDuration;
  inputRange = null;
  inputFilm.clear();
  $('trim').hidden = false;
  rangeChanged();
  sourceUrl = URL.createObjectURL(file);
  video.src = sourceUrl;
  video.controls = true;
  video.muted = false;
  video.hidden = false;
  $('empty').hidden = true;
  $('source-name').textContent = file.name;
  $('video-hint').textContent = '영상을 재생하거나 위치를 이동해 추출 구간을 지정하세요.';
  clearClip();
  status('영상이 준비됐어요.');
}

// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('video-sample').addEventListener('change', async event => {
  const name = event.target.value;
  sampleRequest?.abort();
  if (!name) return;
  if (recorder?.state === 'recording') {
    $('video-sample').value = '';
    status('웹캠 녹화를 먼저 끝내 주세요.', true);
    return;
  }
  const request = new AbortController();
  sampleRequest = request;
  status('테스트 영상을 불러오고 있어요.');
  try {
    const response = await fetch('/samples/' + name, {signal: request.signal});
    if (!response.ok) throw new Error('테스트 영상을 불러오지 못했어요.');
    const blob = await response.blob();
    if (request.signal.aborted) return;
    showSource(new File([blob], testVideos[name][0], {type: 'video/mp4'}), null, name);
  } catch (error) {
    if (!request.signal.aborted) {
      $('video-sample').value = '';
      status(error.message, true);
    }
  } finally {
    if (sampleRequest === request) sampleRequest = null;
  }
});

// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('video-file').addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  if (recorder?.state === 'recording') {
    status('웹캠 녹화를 먼저 끝내 주세요.', true);
    return;
  }
  sampleRequest?.abort();
  showSource(file);
});

// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('camera').addEventListener('click', async () => {
  if (recorder?.state === 'recording') {
    status('웹캠 녹화를 먼저 끝내 주세요.', true);
    return;
  }
  if (stream) {
    stopCamera();
    video.hidden = true;
    $('empty').hidden = false;
    $('source-name').textContent = '선택된 영상 없음';
    $('video-hint').textContent = '웹캠으로 녹화하거나 영상 파일을 선택하세요.';
    return;
  }
  sampleRequest?.abort();
  $('camera').disabled = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('웹캠은 localhost 또는 HTTPS에서 사용할 수 있어요.');
    stream = await navigator.mediaDevices.getUserMedia({video: {width: {ideal: 1280}}, audio: false});
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    sourceUrl = source = null;
    $('video-sample').value = '';
    $('sample-source').hidden = true;
    analysis = null;
    $('trim').hidden = true;
    inputRange = null;
    inputFilm.clear();
    rangeChanged();
    video.removeAttribute('src');
    video.srcObject = stream;
    video.muted = true;
    video.controls = false;
    video.hidden = false;
    $('empty').hidden = true;
    $('source-name').textContent = '웹캠 미리보기';
    $('video-hint').textContent = '최대 15초까지 녹화할 수 있어요.';
    $('record').hidden = false;
    $('camera').textContent = '웹캠 끄기';
    clearClip();
    await video.play();
  } catch (error) {
    status(error.name === 'NotAllowedError' ? '브라우저에서 카메라 접근을 허용해 주세요.' : '웹캠을 열 수 없어요. 영상 파일을 업로드할 수 있어요.', true);
  } finally {
    $('camera').disabled = false;
  }
});

// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('record').addEventListener('click', () => {
  if (recorder?.state === 'recording') {
    recorder.stop();
    return;
  }
  try {
    recorder = createRecorder(stream);
    const activeStream = stream;
    const chunks = [];
    // 브라우저가 전달한 녹화 조각을 모읍니다
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    // 녹화가 끝나면 재생 가능한 영상 파일을 준비합니다
    recorder.onstop = async () => {
      clearTimeout(recordTimer);
      $('record').textContent = '녹화 시작';
      if (!chunks.length) {
        status('녹화가 비어 있어요. 다시 시도해 주세요.', true);
        return;
      }
      if (stream !== activeStream) return;
      $('record').disabled = true;
      status('녹화 영상을 준비하고 있어요…');
      try {
        const file = await finalizeRecording(chunks);
        if (stream === activeStream) showSource(file);
      } catch (error) {
        if (stream === activeStream) status(error.message, true);
      } finally {
        $('record').disabled = false;
      }
    };
    recorder.start();
    $('record').textContent = '녹화 종료';
    status('녹화 중이에요. 전신이 화면에 들어오게 움직여 주세요.');
    recordTimer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 14800);
  } catch {
    status('이 브라우저에서는 녹화를 시작할 수 없어요. 영상 파일을 업로드해 주세요.', true);
  }
});

// 현재 입력과 구간에 쓸 수 있는 분석 결과인지 확인합니다
function analysisAvailable() {
  return !analysis?.partial && analysis?.input === source && analysis?.interval === rangeVersion &&
    (!$('hand-toggle').checked || Array.isArray(analysis?.data.hand_samples));
}

// 분석 결과를 선택한 방식의 캐릭터 애니메이션으로 변환합니다
function applyAnalysis(result, {autoplay = false, position = 0, selection = null} = {}) {
  const {data, range} = result;
  clearClip();
  const map = mapping();
  const partial = result.partial;
  let hands = null;
  let vertical = null;
  const verticalEnabled = !partial && $('vertical-toggle').checked;
  if (partial) {
    clip = makePartialClip(rig, map, data, partial);
    if ($('smooth-toggle').checked) smoothRotationTracks(clip.tracks);
  } else {
    const initial = makeClip(rig, map, data, motionMethod === 'projection' ? 'fit' : motionMethod);
    hands = $('hand-toggle').checked ? addHandMotion(rig, map, bones, data.hand_samples, initial) : null;
    clip = motionMethod === 'projection'
      ? fitVideoProjection(rig, map, bones, data, initial, video.videoWidth / video.videoHeight, $('smooth-toggle').checked)
      : initial;
    if (motionMethod !== 'projection' && $('smooth-toggle').checked) smoothRotationTracks(clip.tracks);
    if (verticalEnabled) vertical = addVerticalMotion(rig, map, data.image_samples,
      video.videoWidth / video.videoHeight, clip);
  }
  mixer = new THREE.AnimationMixer(rig);
  action = mixer.clipAction(clip).setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  outputRange = selection ?? {start: 0, end: clip.duration};
  $('clip-film').hidden = false;
  const frames = outputFilm.setup(clip.duration, outputRange);
  updateOutputRange();
  for (const {canvas, time: frameTime} of frames) {
    setTime(frameTime);
    renderer.render(scene, camera);
    drawThumbnail(canvas, renderer.domElement, renderer.domElement.width, renderer.domElement.height);
  }
  $('clip-name').textContent = clip.name + ' · ' + data.samples.length + '개 자세 샘플';
  aligned = {start: range.start, projection: clip.videoProjection};
  $('fitted-control').hidden = !aligned.projection;
  seekTogether(position);
  const notes = [];
  if (partial) notes.push('선택한 관절로 계산한 뼈 회전 트랙 ' + clip.tracks.length + '개만 적용했어요.');
  if (verticalEnabled) notes.push(vertical ? '골반 높이 변화를 상하 이동으로 적용했어요.' :
    '이 구간에서 상하 이동을 추정할 골반 좌표가 부족해요.');
  if (hands) {
    if (hands.fingerTracks) notes.push('손 ' + hands.palmTracks + '개와 손가락 뼈 ' + hands.fingerTracks + '개의 모션을 적용했어요.');
    else if (hands.palmTracks) notes.push('손바닥 회전을 적용했어요. 이 모델에서 연결 가능한 손가락 뼈를 찾지 못했어요.');
    else notes.push('이 구간에서 손의 자세를 충분히 확인하지 못했어요.');
  }
  if (data.arm_repair_frames) notes.push('팔이 겹친 ' + data.arm_repair_frames + '개 프레임의 관절 위치를 앞뒤 프레임으로 보정했어요.');
  if (clip.heldLegFrames) notes.push('다리가 가려진 ' + clip.heldLegFrames + '개 프레임은 확인된 자세를 유지했어요.');
  status(notes.join(' ') || '클립을 만들었어요. 적용 방식을 전환해 같은 장면을 비교할 수 있어요.');
  updateButtons();
  if (autoplay) void playTogether();
}

// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('hand-toggle').addEventListener('change', () => {
  if (!source) {
    status($('hand-toggle').checked ? '영상을 선택하고 모션을 추출하면 손도 분석해요.' : '전신 관절만 분석해요.');
    return;
  }
  if (!analysisAvailable() || !validMapping() || !clip) {
    status($('hand-toggle').checked ? '모션 추출을 누르면 손 관절도 분석해요.' : '손 모션 옵션을 껐어요.');
    return;
  }
  const position = time, autoplay = Boolean(aligned && !video.paused), selection = outputRange;
  try { applyAnalysis(analysis, {position, autoplay, selection}); }
  catch (error) { status(error.message, true); }
});

// 선택 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
for (const option of ['smooth-toggle', 'vertical-toggle']) $(option).addEventListener('change', () => {
  if (busy || loadingModel || !validMapping() || !clip ||
      (!analysisAvailable() && !(option === 'smooth-toggle' && analysis?.partial && analysis.input === source))) return;
  const position = time, autoplay = Boolean(aligned && !video.paused), selection = outputRange;
  try { applyAnalysis(analysis, {position, autoplay, selection}); }
  catch (error) { status(error.message, true); }
});

for (const mode of motionMethods) {
  // 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
  $('mode-' + mode).addEventListener('click', () => {
    if (motionMethod === mode) return;
    motionMethod = mode;
    for (const choice of motionMethods) {
      $('mode-' + choice).setAttribute('aria-pressed', String(choice === mode));
    }
    if (busy || loadingModel || !validMapping() || !analysisAvailable()) return;
    const position = time, autoplay = Boolean(aligned && !video.paused), selection = outputRange;
    try { applyAnalysis(analysis, {position, autoplay, selection}); }
    catch (error) { status(error.message, true); }
  });
}

// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('extract').addEventListener('click', async () => {
  if (!source || busy || loadingModel || !validMapping()) return;
  const range = getRange();
  if (!range) return;
  if (analysisAvailable()) {
    try { applyAnalysis(analysis, {autoplay: true}); }
    catch (error) { status(error.message, true); }
    return;
  }
  const interval = rangeVersion;
  const input = source;
  clearClip();
  busy = true;
  updateButtons();
  status($('hand-toggle').checked ? '영상에서 전신과 손 관절을 찾고 있어요.' : '영상에서 전신 관절을 찾고 있어요.');
  try {
    const form = new FormData();
    form.append('video', input);
    form.append('start', String(range.start));
    form.append('end', String(range.end));
    form.append('include_hands', String($('hand-toggle').checked));
    const response = await fetch('/api/extract', {method: 'POST', body: form});
    const data = await response.json();
    if (interval !== rangeVersion || source !== input) return;
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : '영상을 분석하지 못했어요.');
    analysis = {input, interval, data, range};
    if (validMapping() && !loadingModel) applyAnalysis(analysis, {autoplay: true});
  } catch (error) {
    if (input === source && interval === rangeVersion) status(error.message, true);
  } finally {
    busy = false;
    updateButtons();
  }
});

// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('play').addEventListener('click', () => {
  if (!clip) return;
  if (!video.paused) pauseTogether();
  else void playTogether();
});
// 클릭 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
$('save').addEventListener('click', () => {
  if (!clip) return;
  const {start, end} = outputRange;
  const trimmedTracks = clip.tracks.map(track => {
    const interpolant = track.createInterpolant();
    const times = [start, ...Array.from(track.times).filter(time => time > start && time < end), end];
    const values = times.flatMap(time => Array.from(interpolant.evaluate(time)));
    return new track.constructor(track.name, times.map(time => time - start), values, track.getInterpolation());
  });
  const trimmed = new THREE.AnimationClip(clip.name, end - start, trimmedTracks);
  const data = THREE.AnimationClip.toJSON(trimmed);
  data.tracks.forEach(track => {
    const [id, property] = track.name.split('.');
    const bone = bones.find(candidate => candidate.uuid === id);
    if (bone?.name && bones.filter(candidate => candidate.name === bone.name).length === 1) {
      const name = THREE.PropertyBinding.sanitizeNodeName(bone.name);
      track.name = name + '.' + property;
    }
  });
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = url;
  const filenames = {direction: 'joint-direction', fit: 'rig-fit', projection: 'video-projection'};
  link.download = (analysis?.partial ? 'selected-joints' : filenames[motionMethod]) + '.clip.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

mountCustomWorkspace(async ({input, range: selectedRange, data, selected}, reveal) => {
  if (!rig || !validMapping()) throw new Error('전신 모션 탭에서 사용할 캐릭터와 뼈 연결을 먼저 확인해 주세요.');
  reveal();
  await new Promise(requestAnimationFrame);
  const loaded = new Promise((resolve, reject) => {
    const timeout = setTimeout(failed, 5000);
    // 영상 준비를 기다리는 이벤트와 타이머를 정리합니다
    function cleanup() {
      clearTimeout(timeout);
      video.removeEventListener('loadedmetadata', ready);
      video.removeEventListener('error', failed);
    }
    // 영상 메타데이터 로드 성공을 알립니다
    function ready() { cleanup(); resolve(); }
    // 영상 로드 또는 준비 시간 초과를 처리합니다
    function failed() { cleanup(); reject(new Error('캐릭터 작업 화면에서 영상을 읽지 못했어요.')); }
    video.addEventListener('loadedmetadata', ready);
    video.addEventListener('error', failed);
  });
  showSource(input);
  await loaded;
  inputRange = {...selectedRange};
  const frames = inputFilm.setup(video.duration, inputRange);
  rangeChanged();
  void videoThumbnails(inputFilm, frames, sourceUrl);
  analysis = {input, interval: rangeVersion, data, range: selectedRange, partial: selected};
  applyAnalysis(analysis);
});

openSample();
