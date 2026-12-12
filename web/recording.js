// 브라우저가 지원하는 형식으로 녹화기를 생성합니다
export function createRecorder(stream) {
  const mimeType = ['video/webm;codecs=vp8','video/webm','video/mp4'].find(type => MediaRecorder.isTypeSupported(type));
  return new MediaRecorder(stream, mimeType ? {mimeType} : {});
}

// 녹화 조각을 서버에 보내 타임라인에서 읽을 MP4를 받습니다
export async function finalizeRecording(chunks) {
  const form = new FormData();
  form.append('video', new Blob(chunks, {type: chunks[0].type}), 'capture');
  const response = await fetch('/api/recording', {method:'POST', body:form});
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw Error(error.detail || '녹화 영상 처리에 실패했어요.');
  }
  return new File([await response.blob()], '웹캠 녹화.mp4', {type:'video/mp4'});
}
