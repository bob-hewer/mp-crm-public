// Torque around the grab point; a central grip is stable and longer lever arms
// react more visibly. Horizontal motion has a small hanging-card bias.
export function dragTilt(
  vx: number,
  vy: number,
  width: number,
  height: number,
  grabX: number,
  grabY: number,
) {
  const armX = width / 2 - grabX;
  const armY = height / 2 - grabY;
  const leverage = Math.min(1, Math.hypot(armX, armY) / 160);
  const torque = vx * (armY / 32 + leverage * 0.65) - (vy * armX) / 100;
  return Math.max(-12, Math.min(12, torque * 5));
}
