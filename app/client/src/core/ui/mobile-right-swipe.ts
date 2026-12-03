export type SwipePoint = { x: number; y: number };
/** A deliberate right swipe, not vertical scrolling or a short diagonal gesture. */
export function mobileRightSwipe(start: SwipePoint, end: SwipePoint, minimum = 86) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  return dx >= minimum && dx >= Math.abs(dy) * 1.5;
}
