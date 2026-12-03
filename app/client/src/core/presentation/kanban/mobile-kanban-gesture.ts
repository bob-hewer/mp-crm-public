/** Swipes are discrete mobile pages, never a free-scroll jump over multiple columns. */
export function mobileKanbanTarget(
  startIndex: number,
  deltaX: number,
  step: number,
  count: number,
) {
  if (step <= 0 || count <= 0) return 0;
  const direction = Math.abs(deltaX) > step / 2 ? (deltaX > 0 ? -1 : 1) : 0;
  return Math.max(0, Math.min(count - 1, startIndex + direction));
}
