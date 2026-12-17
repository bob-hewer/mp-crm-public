import { animate } from 'motion'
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
    let inset = 0
    let shortcut: { start: number; height: number } | undefined
    let slide: { target: number; stop: () => void } | undefined

    const fit = (position: number) => {
      // The reading path gives the editor just the space freed by upper
      // fields. Returning to the first field always restores the fitted size.
      const capacity = available + Math.min(shortcut?.start ?? position, before)
      const height = Math.max(minimum, Math.min(capacity, shortcut?.height ?? Infinity))
      // From the tabs, hold the editor at the top until it reaches its minimum.
      // Replace exactly the lost height above the fold so the strip travels
      // with the scrollbar and reversing the wheel retraces the same path.
      const offset = shortcut ? Math.min(height - minimum, Math.max(0, position - before)) : 0
      if (inset !== offset) {
        inset = offset
        description.style.marginBlockStart = inset ? inset + 'px' : ''
      }
      if (limit !== height - inset) {
        limit = height - inset
        description.style.setProperty('--description-limit', limit + 'px')
      }
    }
    const measure = () => {
      const block = main.getBoundingClientRect()
      const box = description.getBoundingClientRect()
      const upper = Math.round(box.top - block.top - inset)
      const tabHeight = tabs ? tabs.offsetHeight + gap : 0
      const space = viewport.clientHeight - tabHeight - Math.round(block.height - box.height - inset)
        - (description.offsetHeight - description.clientHeight)
      // Moving the editor changes its box but not the surrounding fields.
      if (before === upper && available === space && limit) return
      before = upper
      available = space
      fit(viewport.scrollTop)
    }
    const scrolled = () => {
      const position = viewport.scrollTop
      if (shortcut && !slide && position <= shortcut.start) shortcut = undefined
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

      // A first notch on the tabs reveals the sections. Keep routing the
      // gesture to the card even when the editor moves under the pointer.
      const enter = !shortcut && delta > 0 && tabs?.contains(event.target) && position <= before &&
        position < viewport.scrollHeight - viewport.clientHeight
      if (enter) shortcut = { start: position, height: description.clientHeight }
      if (shortcut) {
        event.preventDefault()
        const step = Math.min(200, Math.round(viewport.clientHeight * 0.28))
        const snapBack = delta < 0 && position + delta <= shortcut.start + step
        // Accumulate fast wheel events without restarting the animation.
        if (slide) {
          if (slide.target === shortcut.start && delta < 0) return
          if (slide.target > shortcut.start && delta > 0) {
            slide.target += delta
            return
          }
          slide.stop()
          slide = undefined
        }
        const target = snapBack ? shortcut.start : position + (enter ? Math.max(delta, step) : delta)
        if ((!enter && !snapBack) || matchMedia('(prefers-reduced-motion: reduce)').matches) {
          viewport.scrollTop = target
          scrolled()
          return
        }
        const motion = animate(0, 1, {
          duration: 0.16, ease: 'easeOut',
          onUpdate(progress) {
            if (!slide) return
            viewport.scrollTop = position + (slide.target - position) * progress
            fit(viewport.scrollTop)
          },
          onComplete() {
            slide = undefined
            scrolled()
          },
        })
        slide = { target, stop: () => motion.stop() }
        return
      }
      if (position > before && delta > 0) {
        if (text.contains(event.target)) {
          event.preventDefault()
          viewport.scrollBy(0, delta)
        }
        return
      }
      if (text.scrollHeight <= text.clientHeight && !text.scrollTop) return
      event.preventDefault()
      // Spend the same delta across boundaries. Large wheel steps and
      // trackpad momentum can cross several stages in one event.
      let remaining = delta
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
    viewport.dataset.scrollGroupY = ''
    viewport.addEventListener('scroll', scrolled)
    viewport.addEventListener('wheel', wheel, { passive: false })
    return () => {
      slide?.stop()
      observer.disconnect()
      delete viewport.dataset.scrollGroupY
      viewport.removeEventListener('scroll', scrolled)
      viewport.removeEventListener('wheel', wheel)
      description.style.removeProperty('--description-limit')
      description.style.removeProperty('margin-block-start')
    }
  }, [view, area, strip, gap, minimum])
}
