import { useLayoutEffect, type RefObject } from 'react'

type ElementRef = RefObject<HTMLDivElement | null>

// A textarea, a table or another editor must get its own wheel input first.
function nestedScroll(target: Element, viewport: HTMLElement, text: HTMLElement) {
  for (let node: Element | null = target; node && node !== viewport; node = node.parentElement) {
    if (node === text) return false
    if (node.scrollHeight > node.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return true
  }
  return false
}

type ScrollLayout = {
  view: ElementRef
  area: ElementRef | null
  strip: ElementRef | null
  gap: number
  minimum: number
}

export function useDescriptionScroll({ view, area, strip, gap, minimum }: ScrollLayout) {
  useLayoutEffect(() => {
    const viewport = view.current
    const description = area?.current
    const main = description?.parentElement
    const tabs = strip?.current
    if (!description || !viewport || !main) return

    let before = 0
    let available = 0
    let limit = 0
    // These constraints apply only after scrolling up at the start or
    // skipping the text from the tabs. Otherwise only the viewport limits it.
    let compressed = Infinity
    let shortcut = Infinity

    // Keep the bottom fields in place while the upper fields leave. CSS
    // sizes short documents intrinsically, including the formatting toolbar.
    const fit = (position: number) => {
      const capacity = available + Math.min(position, before, shortcut)
      const next = Math.max(minimum, Math.min(capacity, compressed))
      if (limit === next) return
      limit = next
      description.style.setProperty('--description-limit', next + 'px')
    }
    const measure = () => {
      const block = main.getBoundingClientRect()
      const box = description.getBoundingClientRect()
      before = Math.round(box.top - block.top)
      const tabHeight = tabs ? tabs.offsetHeight + gap : 0
      available = viewport.clientHeight - tabHeight - Math.round(block.height - box.height)
        - (description.offsetHeight - description.clientHeight)
      fit(viewport.scrollTop)
    }
    const scrolled = () => {
      const position = viewport.scrollTop
      if (position <= shortcut) shortcut = Infinity
      if (position > 0 && shortcut === Infinity) compressed = Infinity
      fit(position)
    }

    const wheel = (event: WheelEvent) => {
      if (!event.cancelable || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey ||
        !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY) || !(event.target instanceof Element)) return
      const text = description.querySelector<HTMLElement>('[data-description-text]')
      if (!text || nestedScroll(event.target, viewport, text)) return
      const position = viewport.scrollTop
      const delta = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? viewport.clientHeight
        : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? parseFloat(getComputedStyle(viewport).fontSize) : 1)
      // A gesture begun on the strip can take the main block away without
      // reading the entire document. Keep its height until it returns.
      if (delta > 0 && tabs?.contains(event.target) && position < viewport.scrollHeight - viewport.clientHeight) {
        shortcut = Math.min(shortcut, position)
        return
      }
      if (position > shortcut || (position > before && delta > 0)) {
        if (text.contains(event.target)) {
          event.preventDefault()
          viewport.scrollBy(0, delta)
        }
        return
      }
      if (delta < 0 && position === 0 && text.scrollTop === 0) {
        if (description.clientHeight <= minimum) return
        event.preventDefault()
        compressed = Math.max(minimum, description.clientHeight + delta)
        fit(0)
        return
      }
      if (text.scrollHeight <= text.clientHeight && !text.scrollTop) return
      event.preventDefault()
      // Spend the same delta across boundaries. Large wheel steps and
      // trackpad momentum can cross several stages in one event.
      let remaining = delta
      if (remaining > 0 && compressed < Infinity) {
        const increase = Math.min(remaining, Math.max(0, available - compressed), text.scrollHeight - text.clientHeight)
        compressed += increase
        remaining -= increase
        if (remaining || compressed >= available) compressed = Infinity
        fit(0)
      }
      const approach = remaining > 0 ? Math.min(remaining, Math.max(0, before - position))
        : Math.max(remaining, Math.min(0, before - position))
      if (approach) {
        fit(position + approach)
        viewport.scrollTop = position + approach
        remaining -= approach
      }
      if (!remaining) return
      const old = text.scrollTop
      text.scrollTop += remaining
      const rest = remaining - (text.scrollTop - old)
      if (rest) viewport.scrollBy(0, rest)
    }

    measure()
    const observer = new ResizeObserver(measure)
    for (const element of [viewport, main, description, tabs]) if (element) observer.observe(element)
    viewport.addEventListener('scroll', scrolled)
    viewport.addEventListener('wheel', wheel, { passive: false })
    return () => {
      observer.disconnect()
      viewport.removeEventListener('scroll', scrolled)
      viewport.removeEventListener('wheel', wheel)
      description.style.removeProperty('--description-limit')
    }
  }, [view, area, strip, gap, minimum])
}
