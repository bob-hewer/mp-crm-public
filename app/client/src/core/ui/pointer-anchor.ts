export function pointerAnchor(event: MouseEvent) {
  if (event.detail === 0) return undefined;
  const { clientX: x, clientY: y } = event;
  return { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) };
}
