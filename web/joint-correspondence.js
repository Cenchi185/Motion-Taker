// Source landmarks identify the joint at which the mapped GLB bone starts.
export const sourceJoints = {
  hips: {indices: [23, 24], label: '양쪽 엉덩관절 중심', child: 'chest'},
  chest: {indices: [11, 12], label: '양쪽 어깨 중심'},
  neck: {indices: [11, 12], label: '양쪽 어깨 중심 (목 방향 기준)', child: 'head'},
  head: {indices: [7, 8], label: '양쪽 귀 중심 (머리 기준)'},
  leftUpper: {indices: [11], label: '왼쪽 어깨', child: 'leftLower'},
  leftLower: {indices: [13], label: '왼쪽 팔꿈치', child: 'leftHand'},
  leftHand: {indices: [15], label: '왼쪽 손목'},
  rightUpper: {indices: [12], label: '오른쪽 어깨', child: 'rightLower'},
  rightLower: {indices: [14], label: '오른쪽 팔꿈치', child: 'rightHand'},
  rightHand: {indices: [16], label: '오른쪽 손목'},
  leftThigh: {indices: [23], label: '왼쪽 엉덩관절', child: 'leftShin'},
  leftShin: {indices: [25], label: '왼쪽 무릎', child: 'leftFoot'},
  leftFoot: {indices: [27], label: '왼쪽 발목', child: 'leftToe'},
  leftToe: {indices: [31], label: '왼쪽 발끝'},
  rightThigh: {indices: [24], label: '오른쪽 엉덩관절', child: 'rightShin'},
  rightShin: {indices: [26], label: '오른쪽 무릎', child: 'rightFoot'},
  rightFoot: {indices: [28], label: '오른쪽 발목', child: 'rightToe'},
  rightToe: {indices: [32], label: '오른쪽 발끝'},
};

// 선택 관절의 대응 관계를 영상 위에 읽기 쉽게 표시합니다
export function drawJointLabel(context, point, text, width, height) {
  context.save();
  context.font = '600 12px system-ui, sans-serif';
  const padding = 6;
  const labelWidth = context.measureText(text).width + padding * 2;
  const x = Math.max(2, Math.min(width - labelWidth - 2, point.x + 10));
  const y = Math.max(2, Math.min(height - 24, point.y - 30));
  context.fillStyle = '#161c25eb';
  context.fillRect(x, y, labelWidth, 22);
  context.fillStyle = '#fff19d';
  context.textBaseline = 'middle';
  context.fillText(text, x + padding, y + 11);
  context.restore();
}
