// A coordinated viewport can add the distance travelled inside a nested
// document. Wheel input and thumb dragging must use the same coordinates.
export const verticalScrollRanges = new WeakMap<HTMLElement, {
  read: () => { top: number; height: number }
  scrollBy: (distance: number) => void
}>()

// Chromium may latch a diagonal gesture to the horizontal viewport and
// discard its vertical component. Only split gestures that need two owners.
function verticalOwner(element: HTMLElement) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) {
      return parent
    }
  }
  return window
}

export function scrollWheel(owner: HTMLElement, event: WheelEvent, horizontalThumb = false) {
  if (event.defaultPrevented || !event.cancelable || event.ctrlKey || event.metaKey) return
  const side = !event.deltaX && (horizontalThumb || event.shiftKey)
  const dx = side ? event.deltaY : event.deltaX
  const dy = side ? 0 : event.deltaY
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? parseFloat(getComputedStyle(owner).fontSize) : 1
  const page = event.deltaMode === WheelEvent.DOM_DELTA_PAGE
  event.preventDefault()
  if (dx) owner.scrollBy(dx * (page ? owner.clientWidth : unit), 0)
  if (dy) {
    const distance = dy * (page ? owner.clientHeight : unit)
    const range = verticalScrollRanges.get(owner)
    if (range) range.scrollBy(distance)
    else {
      const target = owner.scrollHeight <= owner.clientHeight ? verticalOwner(owner) : owner
      target.scrollBy(0, distance)
    }
  }
}

export function splitWheelAxes(element: HTMLElement | null) {
  if (!element) return
  const wheel = (event: WheelEvent) => {
    if (!event.deltaX || !event.deltaY || event.shiftKey) return
    if (element.scrollWidth <= element.clientWidth || element.scrollHeight > element.clientHeight) return
    scrollWheel(element, event)
  }
  element.addEventListener('wheel', wheel, { passive: false })
  return () => element.removeEventListener('wheel', wheel)
}
