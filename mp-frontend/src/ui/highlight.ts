// Paint on a separate layer so focus rings, validation and existing shadows
// remain intact. Restart just this effect on another change to the same node.
const duration = 1600
const active = new WeakMap<HTMLElement, () => void>()

export function highlight(node: HTMLElement) {
  active.get(node)?.()
  node.dataset.crmHighlight = ''
  const fade = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? node.animate?.([{ opacity: 1, offset: 0.2 }, { opacity: 0 }], {
      pseudoElement: '::before', duration, easing: 'ease-out', fill: 'forwards',
    }) : undefined
  // Restarting a fade or leaving a setting can cancel it before it finishes.
  void fade?.finished.catch((error: unknown) => {
    if (!(error instanceof DOMException && error.name === 'AbortError')) throw error
  })
  const timer = window.setTimeout(clear, duration)
  function clear() {
    if (active.get(node) !== clear) return
    active.delete(node)
    window.clearTimeout(timer)
    fade?.cancel()
    delete node.dataset.crmHighlight
  }
  active.set(node, clear)
  return clear
}
