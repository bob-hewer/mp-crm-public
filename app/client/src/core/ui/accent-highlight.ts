/** Shared accent glow for fields and search destinations; never changes geometry. */
const active = new WeakMap<Element, Animation>();
export function accentHighlight(element: HTMLElement): void {
  if (!element.animate) return;
  active.get(element)?.cancel();
  const glow =
    'inset 0 0 0 1px color-mix(in srgb, var(--brand) 55%, transparent), ' +
    '0 0 0 1px color-mix(in srgb, var(--brand) 18%, transparent), ' +
    '0 0 12px 2px color-mix(in srgb, var(--brand) 22%, transparent)';
  const none = 'inset 0 0 0 1px transparent, 0 0 0 1px transparent, 0 0 12px 2px transparent';
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const frames = reduced
    ? [{ boxShadow: glow }, { boxShadow: glow }]
    : [
        { boxShadow: none, offset: 0 },
        { boxShadow: glow, offset: 0.12 },
        { boxShadow: glow, offset: 0.45 },
        { boxShadow: none, offset: 1 },
      ];
  const animation = element.animate(frames, { duration: 2200, easing: 'ease-out' });
  active.set(element, animation);
}
