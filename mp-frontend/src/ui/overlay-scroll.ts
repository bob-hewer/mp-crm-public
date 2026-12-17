import { scrollWheel, verticalScrollRanges } from './wheel-scroll'

// Use a single capture listener for the document, nested lists, portals and
// native textareas. Wrapping a Base UI popup or table changes its sizing and
// focus owner. Only recently scrolled elements need an indicator or observer.
const idleDelay = 1000
const groupIdleDelay = 500
const canScroll = /^(auto|scroll|overlay)$/

type Track = { left: number; top: number; width: number; height: number; ink: string; sharedCorner: boolean }

function showThumb(owner: HTMLElement, vertical: boolean) {
  const thumb = document.createElement('div')
  thumb.dataset.scrollThumb = vertical ? 'vertical' : 'horizontal'
  thumb.ariaHidden = 'true'
  thumb.className = `fixed start-0 top-0 z-1000 touch-none select-none rounded-full bg-neutral-ink/45 hover:bg-neutral-ink/70
    pointer-events-auto cursor-default ${vertical ? 'w-scroll-thumb' : 'h-scroll-thumb'}`
  document.body.append(thumb)
  let scale = 1
  let drag: { pointer: number; offset: number } | undefined
  const coord = vertical ? 'clientY' : 'clientX'

  thumb.onpointerdown = event => {
    if (event.button !== 0) return
    event.preventDefault()
    thumb.setPointerCapture(event.pointerId)
    const offset = vertical ? verticalScrollRanges.get(owner)?.read().top ?? owner.scrollTop : owner.scrollLeft
    drag = { pointer: event[coord], offset }
  }
  thumb.onpointermove = event => {
    if (drag && thumb.hasPointerCapture(event.pointerId)) {
      const next = drag.offset + (event[coord] - drag.pointer) * scale
      if (!vertical) owner.scrollLeft = next
      else {
        const range = verticalScrollRanges.get(owner)
        if (range) range.scrollBy(next - range.read().top)
        else owner.scrollTop = next
      }
    }
  }
  thumb.onlostpointercapture = () => { drag = undefined }
  thumb.onwheel = event => scrollWheel(owner, event, !vertical)

  return {
    remove: () => thumb.remove(),
    dragging: () => !!drag,
    place({ left, top, width, height, ink, sharedCorner }: Track, contentSize: number, offset: number) {
      // Keep the horizontal thumb within reach even if a long table extends
      // below the window. Its range still reflects the whole scroll container.
      const viewport = vertical ? owner.clientHeight : owner.clientWidth
      const range = contentSize - viewport
      const thickness = vertical ? thumb.offsetWidth : thumb.offsetHeight
      const gap = thickness / 3
      // A two-axis viewport reserves the corner even when only one thumb
      // is visible, keeping the drag scale stable when the other axis moves.
      const corner = sharedCorner ? thickness + gap : 0
      const track = (vertical ? height : width) - 2 * gap - corner
      if (width <= 2 * gap + thickness || height <= 2 * gap + thickness) {
        thumb.style.visibility = 'hidden'
        return
      }
      const length = Math.min(track, Math.max(thickness * 3, track * viewport / (viewport + range)))
      thumb.style.visibility = range > 0 && length < track ? 'visible' : 'hidden'
      if (range <= 0 || length >= track) return
      scale = range / (track - length)
      const position = Math.min(track - length, Math.max(0, offset / scale))
      const x = left + (vertical ? width - thickness - gap : gap + position)
      const y = top + (vertical ? gap + position : height - thickness - gap)
      thumb.style.setProperty('--color-neutral-ink', ink)
      thumb.style[vertical ? 'height' : 'width'] = length + 'px'
      thumb.style.translate = `${x}px ${y}px`
    },
  }
}

function install() {
  const root = document.documentElement
  const active = new Map<HTMLElement, ReturnType<typeof observe>>()
  // Scroll events report the new position only. Keep the last offsets
  // after idle so a stationary, non-zero axis stays hidden on the next move.
  const positions = new WeakMap<HTMLElement, { left: number; top: number }>()
  root.dataset.overlayScroll = ''
  let frame = 0

  function layout() {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      for (const entry of active.values()) entry.update()
    })
  }

  function observe(owner: HTMLElement) {
    const page = owner === document.scrollingElement
    const timers = { x: 0, y: 0 }
    let x: ReturnType<typeof showThumb> | undefined
    let y: ReturnType<typeof showThumb> | undefined
    const resize = new ResizeObserver(layout)
    resize.observe(owner)

    function remove() {
      clearTimeout(timers.x)
      clearTimeout(timers.y)
      resize.disconnect()
      x?.remove()
      y?.remove()
      active.delete(owner)
    }
    function moved(axis: 'x' | 'y') {
      // Separate wheels can report their deltas many frames apart. A new
      // movement only extends the lifetime of the axis that actually moved.
      clearTimeout(timers[axis])
      const delay = axis === 'y' && verticalScrollRanges.has(owner) ? groupIdleDelay : idleDelay
      timers[axis] = window.setTimeout(() => {
        if ((axis === 'x' ? x : y)?.dragging()) return moved(axis)
        timers[axis] = 0
        if (!timers.x && !timers.y) remove()
        else layout()
      }, delay)
    }
    function update() {
      if (!owner.isConnected || !owner.clientWidth || !owner.clientHeight) return remove()
      const box = owner.getBoundingClientRect()
      const left = page ? 0 : box.left + owner.clientLeft
      const top = page ? 0 : box.top + owner.clientTop
      const width = owner.clientWidth
      const height = owner.clientHeight
      const css = getComputedStyle(owner)
      const theme = page ? document.querySelector<HTMLElement>('[lang].bg-page') : null
      const ink = (theme ? getComputedStyle(theme) : css).getPropertyValue('--color-neutral-ink')
      // Synchronized panes can share a thumb on either axis while both
      // retain their native scrolling and wheel/keyboard behaviour.
      const contentWidth = owner.scrollWidth
      const range = verticalScrollRanges.get(owner)?.read()
      const contentHeight = range?.height ?? owner.scrollHeight
      const horizontal = contentWidth > width && (page || canScroll.test(css.overflowX)) &&
        css.getPropertyValue('--overlay-scroll-x').trim() !== 'none'
      const vertical = contentHeight > height && (page || canScroll.test(css.overflowY)) &&
        css.getPropertyValue('--overlay-scroll-y').trim() !== 'none'
      if (horizontal && timers.x) x ??= showThumb(owner, false)
      else if (x) {
        x.remove()
        x = undefined
      }
      if (vertical && timers.y) y ??= showThumb(owner, true)
      else if (y) {
        y.remove()
        y = undefined
      }
      const start = Math.max(0, left)
      const upper = Math.max(0, top)
      const visibleWidth = Math.min(left + width, root.clientWidth) - start
      const visibleHeight = Math.min(top + height, root.clientHeight) - upper
      const track = { left: start, top: upper, width: visibleWidth, height: visibleHeight, ink, sharedCorner: horizontal && vertical }
      x?.place(track, contentWidth, owner.scrollLeft)
      y?.place(track, contentHeight, range?.top ?? owner.scrollTop)
    }
    return { update, moved, remove }
  }

  function scrolled(event: Event) {
    const owner = event.target === document ? document.scrollingElement : event.target
    if (!(owner instanceof HTMLElement) || owner instanceof HTMLInputElement) return
    const previous = positions.get(owner)
    const left = owner.scrollLeft
    const top = owner.scrollTop
    const movedX = left !== (previous?.left ?? 0)
    const movedY = top !== (previous?.top ?? 0)
    if (!movedX && !movedY) return
    positions.set(owner, { left, top })
    if (movedX) indicate(owner, 'x')
    if (movedY) {
      // Both scroll events update the very same thumb on the outer edge.
      const group = owner.hasAttribute('data-scroll-member-y') ? owner.closest<HTMLElement>('[data-scroll-group-y]') : null
      indicate(group ?? owner, 'y')
    }
    layout()
  }

  function indicate(owner: HTMLElement, axis: 'x' | 'y') {
    let entry = active.get(owner)
    if (!entry) {
      const style = getComputedStyle(owner)
      if (owner !== document.scrollingElement && !canScroll.test(style.overflowX) && !canScroll.test(style.overflowY)) return
      entry = observe(owner)
      active.set(owner, entry)
    }
    entry.moved(axis)
  }

  document.addEventListener('scroll', scrolled, { capture: true, passive: true })
  window.addEventListener('resize', layout)
  return () => {
    document.removeEventListener('scroll', scrolled, true)
    window.removeEventListener('resize', layout)
    cancelAnimationFrame(frame)
    for (const entry of active.values()) entry.remove()
    delete root.dataset.overlayScroll
  }
}

const dispose = install()
if (import.meta.hot) import.meta.hot.dispose(dispose)
