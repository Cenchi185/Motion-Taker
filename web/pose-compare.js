const groups = [
  [[11,12],[23,24],[11,23],[12,24]],
  [[11,13],[13,15]], [[12,14],[14,16]],
  [[23,25],[25,27]], [[24,26],[26,28]],
];
export const labels = ['몸통','왼팔','오른팔','왼다리','오른다리'];
const weights = {golf:[3,2,2,1,1], yoga:[2,2,2,2,2], fitness:[2,1,1,2,2]};
// 값의 평균을 구합니다
const mean = values => values.reduce((sum,v)=>sum+v,0) / values.length;

// 신뢰할 수 있는 두 관절에서 단위 방향 벡터를 구합니다
function direction(row, a, b) {
  if (!(row[a]?.[3] >= .45 && row[b]?.[3] >= .45)) return null;
  const v = [0,1,2].map(i=>row[b][i]-row[a][i]);
  const length = Math.hypot(...v);
  return length > .01 ? v.map(n=>n/length) : null;
}
// 두 방향 벡터가 이루는 각도를 도 단위로 반환합니다
function angle(a,b) {
  const dot = a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  return Math.acos(Math.min(1, Math.max(-1,dot))) * 180 / Math.PI;
}
// 영상의 포즈를 비교에 필요한 뼈 방향 데이터로 변환합니다
function describe(data) {
  const stride = Math.max(1, Math.ceil(data.samples.length / 150));
  return data.samples.filter((_,i)=>i%stride===0).map(([time,row])=>({
    time, bones: groups.map(edges=>edges.map(([a,b])=>direction(row,a,b)))
  }));
}
// 대응하는 신체 부위의 뼈 방향과 굽힘 차이를 계산합니다
function difference(a,b) {
  const angles = [];
  for (let i=0; i<a.length; i++) if (a[i] && b[i]) angles.push(angle(a[i],b[i]));
  if (angles.length < 2) return null;
  const bend = Math.abs(angle(a[0],a[1])-angle(b[0],b[1]));
  return .65*mean(angles)+.35*bend;
}
// 측정 가능한 부위에 가중치를 적용해 오차를 집계합니다
function weighted(errors, w) {
  let sum=0, total=0, count=0;
  errors.forEach((e,i)=>{
    if (e === null) return;
    sum+=e*w[i]; total+=w[i]; count++;
  });
  return count >= 2 ? sum/total : null;
}
// 두 동작을 시간축에서 정렬하고 유사도와 가장 다른 순간을 계산합니다
export function compare(reference, user, kind) {
  const a=describe(reference), b=describe(user), w=weights[kind];
  const n=a.length, m=b.length;
  if (Math.min(n,m)<5) throw Error('두 영상에서 조금 더 긴 구간을 골라 주세요.');
  // DTW with a penalty for repeating a frame and a bounded phase offset.
  const cost=Array.from({length:n+1},()=>new Float64Array(m+1).fill(Infinity));
  const moves=Array.from({length:n+1},()=>new Uint8Array(m+1));
  cost[0][0]=0;
  // 두 프레임의 부위별 오차를 계산합니다
  const errorsAt=(i,j)=>a[i].bones.map((part,k)=>difference(part,b[j].bones[k]));
  for (let i=1;i<=n;i++) for (let j=1;j<=m;j++) {
    if (Math.abs(i/n-j/m)>.35) continue;
    const options=[cost[i-1][j-1],cost[i-1][j]+3,cost[i][j-1]+3];
    const best=Math.min(...options);
    moves[i][j]=options.indexOf(best);
    cost[i][j]=best+(weighted(errorsAt(i-1,j-1),w) ?? 90);
  }
  const path=[];
  let i=n,j=m;
  while(i && j) {
    const move=moves[i][j];
    const errors=errorsAt(i-1,j-1);
    path.push({ref:a[i-1].time,mine:b[j-1].time,errors,error:weighted(errors,w)});
    if(move!==2) i--;
    if(move!==1) j--;
  }
  path.reverse();
  const valid=path.filter(p=>p.error!==null);
  if(valid.length<path.length*.55) throw Error('공통으로 보이는 신체 부위가 부족해요. 전신이 보이는 구간을 선택하세요.');
  // 각도 차이를 유사도로 변환합니다
  const score=degrees=>Math.max(0,Math.round(100*(1-degrees/90)));
  const parts=labels.map((_,k)=>{
    const values=valid.map(p=>p.errors[k]).filter(v=>v!==null);
    return values.length>=path.length*.3 ? score(mean(values)) : null;
  });
  const worst=valid.reduce((p,q)=>p.error>q.error?p:q);
  return {parts, path, worst, total:score(mean(valid.map(p=>p.error))), coverage:Math.round(valid.length/path.length*100)};
}
