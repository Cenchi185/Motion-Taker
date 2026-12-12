import {createRecorder, finalizeRecording} from './recording.js';
import {createFilmstrip, videoThumbnails} from './filmstrip.js';
import {makeOverlay} from './skeleton-overlay.js';
import {compare, labels} from './pose-compare.js';

// ID로 화면 요소를 찾습니다
const $ = id => document.getElementById(id);
const root=$('compare-workspace'), kind=$('compare-kind'), example=$('compare-example');
const run=$('compare-run'), sync=$('compare-sync'), bones=$('compare-bones');
const camera=$('compare-camera'), record=$('compare-record'), count=$('mine-count');
const catalog={
  golf:[['드라이버 스윙','golf-drive.webm',5200681],['퍼팅','golf-putt.webm',36243907],
    ['벙커 샷','golf-bunker.mp4',6256766],['페어웨이 스윙','golf-fairway.mp4',4128811],
    ['측면 스윙','golf-side.mp4',37151503]],
  yoga:[['나무 자세','yoga-tree.webm',6323275],['전사 자세','yoga-warrior.webm',8539268],
    ['코브라 자세','yoga-cobra.mp4',4918025],['팔꿈치 플랭크','yoga-plank.mp4',7589746],
    ['사이드 앵글 자세','yoga-side.mp4',9003265]],
  fitness:[['스쿼트','squats.mp4',5547221],['팔벌려뛰기','jumping-jacks.mp4',5025960],
    ['런지','fitness-lunge.mp4',5510124],['푸시업','fitness-pushup.mp4',4742661],
    ['팔 스트레칭','arm-stretch.mp4',6446265]]
};
let job, result, stream, recorder, timer, playback, cameraVersion=0, sampleVersion=0;
// 비교 화면에 안내 메시지를 표시합니다
const message = text => $('compare-status').textContent=text;
// 동작 맞춤 재생을 멈추고 버튼을 복원합니다
function stopPlayback(){
  if (!playback) return;
  cancelAnimationFrame(playback);
  playback=0;
  ref.video.pause();
  mine.video.pause();
  sync.textContent='함께 재생';
}
// 비교 화면의 버튼과 진행 상태를 갱신합니다
function update(){
  run.disabled=Boolean(job || stream || !ref.range || !mine.range);
  run.textContent=job?'비교 중…':'동작 비교 시작';
  sync.disabled=!result;
  root.setAttribute('aria-busy',String(Boolean(job)));
  $('compare-result').hidden=!result;
}
// 진행 중인 비교를 취소하고 이전 결과를 지웁니다
function reset(){
  stopPlayback();
  job?.abort();
  job=null;
  result=null;
  message('');
  for(const side of [ref,mine]) side.overlay(null);
  update();
}
// 영상 패널의 파일과 타임라인 및 관절 표시를 관리합니다
function side(id){
  const video=$(id+'-video'), fileInput=$(id+'-file'), name=$(id+'-name');
  const overlay=makeOverlay($(id+'-canvas'),video,bones);
  const media={id,video,overlay};
  // 비교 구간을 바꾸고 기존 결과를 초기화합니다
  function range(start,end){
    media.range={start,end};
    $(id+'-range').textContent=start.toFixed(2)+' – '+end.toFixed(2)+'초';
    reset();
  }
  const strip=createFilmstrip(id,t=>{stopPlayback();video.pause();video.currentTime=t;},range,15);
  // 영상 파일을 패널과 타임라인에 연결합니다
  media.load=(file, title, source, duration)=>{
    video.pause();
    if(media.url) URL.revokeObjectURL(media.url);
    strip.clear();
    $(id+'-trim').hidden=true;
    media.file=file;
    media.range=null;
    media.duration=duration;
    name.textContent=title;
    const link=$(id+'-source');
    link.hidden=!source;
    if(source) link.href='https://www.pexels.com/video/'+source+'/';
    video.srcObject=null;
    video.removeAttribute('src');
    media.url=file?URL.createObjectURL(file):null;
    if(file) video.src=media.url;
    video.load();
    reset();
  };
  // 영상 길이를 읽고 비교 구간을 초기화합니다
  video.onloadedmetadata=()=>{
    if(!media.file || video.currentSrc!==media.url) return;
    const duration=Number.isFinite(video.duration)?video.duration:media.duration;
    if(!(duration>0)) return message('영상 길이를 확인할 수 없어요. 다른 파일을 선택해 주세요.');
    $(id+'-trim').hidden=false;
    range(0,Math.min(duration,15));
    videoThumbnails(strip,strip.setup(duration,media.range),media.url);
  };
  // 발생한 오류를 화면에 표시합니다
  video.onerror=()=>{if(media.file){media.range=null;reset();message('영상을 읽지 못했어요. MP4 또는 WebM 파일을 확인하세요.');}};
  // 재생 위치에 맞춰 관절을 다시 그립니다
  media.draw=()=>{
    if(!media.range) return;
    strip.setCursor(video.currentTime);
    if(result) overlay(media.data.image_samples,video.currentTime-media.range.start);
  };
  video.ontimeupdate=video.onseeked=media.draw;
  // fileInput 요소의 선택 변경에 반응합니다
  fileInput.onchange=()=>{
    const file=fileInput.files[0];
    if(!file) return;
    fileInput.value='';
    if(id==='mine') closeCamera();
    else {sampleVersion++;example.value='';}
    media.load(file,file.name);
  };
  return media;
}
const ref=side('ref'), mine=side('mine');
// 선택한 기준 샘플을 불러옵니다
async function sample(){
  const version=++sampleVersion;
  if(!example.value){ref.load(null,'기준 영상을 업로드하세요');return;}
  const [title,file,source]=catalog[kind.value][Number(example.value)];
  ref.load(null,'영상 불러오는 중…');
  try{
    const response=await fetch('/samples/'+file);
    if(!response.ok) throw Error();
    const blob=await response.blob();
    if(version===sampleVersion) ref.load(new File([blob],file,{type:blob.type}),title,source);
  }catch{if(version===sampleVersion) message('기준 영상을 불러오지 못했어요.');}
}
// 종목에 맞는 기준 영상 목록을 구성합니다
function examples(){
  example.replaceChildren(...catalog[kind.value].map(([title],i)=>new Option(title,String(i))),new Option('직접 업로드',''));
  example.value='0';
  sample();
}
kind.onchange=examples;
example.onchange=sample;
// bones 요소의 선택 변경에 반응합니다
bones.onchange=()=>{ref.draw();mine.draw();};
// 카메라와 녹화 타이머를 정리합니다
function closeCamera(){
  cameraVersion++;
  clearTimeout(timer);
  count.hidden=true;
  count.classList.remove('recording');
  if(recorder?.state==='recording') recorder.stop();
  recorder=null;
  if(stream){
    stream.getTracks().forEach(track=>track.stop());
    mine.video.srcObject=null;
    stream=null;
  }
  mine.video.controls=true;
  camera.textContent='웹캠 켜기';
  record.hidden=true;
  record.disabled=false;
  record.textContent='녹화 시작';
  $('compare-delay').disabled=false;
  update();
}
// camera 요소의 클릭에 반응합니다
camera.onclick=async()=>{
  if(stream){closeCamera();message('');return;}
  const version=++cameraVersion;
  try{
    if(!window.MediaRecorder || !navigator.mediaDevices) throw Error();
    const live=await navigator.mediaDevices.getUserMedia({video:true,audio:false});
    if(version!==cameraVersion){live.getTracks().forEach(t=>t.stop());return;}
    stream=live;
    mine.load(null,'녹화는 최대 15초까지 가능해요');
    mine.video.controls=false;
    mine.video.srcObject=live;
    await mine.video.play();
    if(version!==cameraVersion) return;
    camera.textContent='웹캠 끄기';
    record.hidden=false;
    live.getVideoTracks()[0].onended=()=>{if(stream===live)closeCamera();};
  }catch{if(version===cameraVersion){closeCamera();message('웹캠 연결과 카메라 권한을 확인해 주세요.');}}
};
// record 요소의 클릭에 반응합니다
record.onclick=()=>{
  if(recorder?.state==='recording'){recorder.stop();return;}
  const version=cameraVersion;
  let remaining=Number($('compare-delay').value);
  record.disabled=true;
  $('compare-delay').disabled=true;
  // 카운트다운을 진행하고 녹화를 시작합니다
  function tick(){
    if(version!==cameraVersion)return;
    count.hidden=false;
    if(remaining>0){
      count.textContent=remaining--;
      timer=setTimeout(tick,1000);
      return;
    }
    try{
      const chunks=[];
      const rec=createRecorder(stream);
      recorder=rec;
      const start=performance.now();
      // 브라우저가 전달한 녹화 조각을 모읍니다
      rec.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
      // 발생한 오류를 화면에 표시합니다
      rec.onerror=()=>{if(version===cameraVersion){closeCamera();message('녹화를 완료하지 못했어요.');}};
      // 녹화가 끝나면 재생 가능한 영상 파일을 준비합니다
      rec.onstop=async()=>{
        if(version!==cameraVersion)return;
        closeCamera();
        const finished=cameraVersion;
        if(!chunks.length)return message('녹화 영상이 비어 있어요.');
        message('녹화 영상을 준비하고 있어요…');
        try {
          const file=await finalizeRecording(chunks);
          if(finished===cameraVersion) mine.load(file,'웹캠 녹화 영상');
        } catch(error) {
          if(finished===cameraVersion) message(error.message);
        }
      };
      rec.start();
      record.disabled=false;
      record.textContent='녹화 종료';
      // 녹화 남은 시간을 표시하고 제한 시간에 종료합니다
      function clock(){
        const left=15-(performance.now()-start)/1000;
        if(rec.state!=='recording')return;
        if(left<=0){rec.stop();return;}
        count.classList.add('recording');
        count.textContent='● '+Math.ceil(left)+'초';
        timer=setTimeout(clock,150);
      }
      clock();
    }catch{closeCamera();message('이 브라우저에서 녹화를 시작할 수 없어요.');}
  }
  tick();
};

// 비교 구간의 관절 데이터를 서버에 요청합니다
async function extract(side,signal){
  const form=new FormData();
  form.append('video',side.file);
  form.append('start',side.range.start);
  form.append('end',side.range.end);
  const response=await fetch('/api/extract',{method:'POST',body:form,signal});
  const data=await response.json();
  if(!response.ok) throw Error(data.detail || '동작 추출에 실패했어요.');
  return data;
}
// 비교에 대응하는 두 프레임으로 이동합니다
function focusPair(pair){
  stopPlayback();
  for(const side of [ref,mine]){
    side.video.pause();
    side.video.currentTime=side.range.start+pair[side.id];
  }
}
// 유사도 점수와 차이가 가장 큰 구간을 표시합니다
function display(){
  $('compare-score').textContent=result.total+'%';
  const parts=$('compare-parts');
  parts.replaceChildren();
  result.parts.forEach((score,index)=>{
    const item=document.createElement('div');
    item.textContent=labels[index]+'  '+(score===null?'측정 부족':score+'%');
    if(score!==null){
      const bar=document.createElement('progress');
      bar.max=100;
      bar.value=score;
      bar.setAttribute('aria-label',labels[index]);
      bar.style.accentColor=score>=80?'#b8f275':score>=60?'#ffcf65':'#ff8383';
      item.append(bar);
    }
    parts.append(item);
  });
  const worst=result.worst;
  const largest=Math.max(...worst.errors.filter(e=>e!==null));
  $('compare-focus').textContent='가장 다른 순간 보기 · '+labels[worst.errors.indexOf(largest)]+' · 내 영상 '+(mine.range.start+worst.mine).toFixed(2)+'초';
  $('compare-detail').textContent='비교 가능 구간 '+result.coverage+'% · 동작 속도를 맞춘 뒤 관절 각도와 뼈 방향을 비교한 참고 점수예요.';
  focusPair(result.path[0]);
  ref.draw();
  mine.draw();
}
$('compare-focus').onclick=()=>focusPair(result.worst);
// run 요소의 클릭에 반응합니다
run.onclick=async()=>{
  if(run.disabled)return;
  reset();
  const controller=new AbortController();
  job=controller;
  update();
  try{
    for(const side of [ref,mine]){
      side.video.pause();
      message(side===ref?'기준 영상에서 자세를 찾고 있어요.':'내 영상에서 자세를 찾고 있어요.');
      const data=await extract(side,controller.signal);
      if(job!==controller)return;
      side.data=data;
    }
    result=compare(ref.data,mine.data,kind.value);
    display();
    message('비교 완료');
  }catch(error){if(job===controller){result=null;message(error.message);}}
  finally{if(job===controller){job=null;update();}}
};
// sync 요소의 클릭에 반응합니다
sync.onclick=()=>{
  if(playback){stopPlayback();return;}
  if(!result)return;
  focusPair(result.path[0]);
  sync.textContent='재생 중지';
  let cursor=0;
  // 기준 영상의 재생 위치에 맞춰 내 영상을 이동합니다
  function frame(){
    const time=ref.video.currentTime-ref.range.start;
    while(cursor+1<result.path.length && result.path[cursor+1].ref<=time)cursor++;
    const target=mine.range.start+result.path[cursor].mine;
    if(!mine.video.seeking && Math.abs(mine.video.currentTime-target)>.025)mine.video.currentTime=target;
    ref.draw();
    mine.draw();
    if(ref.video.ended || ref.video.currentTime>=ref.range.end || ref.video.paused){
      focusPair(result.path.at(-1));
      return;
    }
    playback=requestAnimationFrame(frame);
  }
  playback=requestAnimationFrame(frame);
  ref.video.play().catch(()=>{stopPlayback();message('영상 재생을 시작하지 못했어요.');});
};
let initialized=false;
// workspace-change 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
document.addEventListener('workspace-change',({detail})=>{
  if(detail===2){
    if(!initialized){initialized=true;examples();}
    ref.draw();mine.draw();
  }else{
    stopPlayback();
    ref.video.pause();mine.video.pause();
    closeCamera();
  }
});
window.addEventListener('pagehide',closeCamera);
// 화면 크기 변경 이벤트에 맞춰 화면 또는 작업 상태를 갱신합니다
window.addEventListener('resize',()=>{if(!root.hidden){ref.draw();mine.draw();}});
