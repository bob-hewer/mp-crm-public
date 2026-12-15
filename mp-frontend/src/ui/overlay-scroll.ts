import { scrollWheel } from './wheel-scroll'

// Use a single capture listener for the document, nested lists, portals and
// native textareas. Wrapping a Base UI popup or table changes its sizing and
// focus owner. Only recently scrolled elements need an indicator or observer.
const idleDelay = 1000
const canScroll = /^(auto|scroll|overlay)$/

function showThumb(owner: HTMLElement, vertical: boolean) {
  const thumb = document.createElement('div')
  thumb.dataset.scrollThumb = vertical ? 'vertical' : 'horizontal'
  thumb.ariaHidden = 'true'
  thumb.className = `fixed start-0 top-0 z-1000 touch-none select-none rounded-full bg-neutral-ink/45 hover:bg-neutral-ink/70
    pointer-events-auto cursor-grab active:cursor-grabbing ${vertical ? 'w-scroll-thumb' : 'h-scroll-thumb'}`
  document.body.append(thumb)
  let scale = 1
  let drag: { pointer: number; offset: number } | undefined
  const coord = vertical ? 'clientY' : 'clientX'
  const offset = vertical ? 'scrollTop' : 'scrollLeft'

  thumb.onpointerdown = event => {
    if (event.button !== 0) return
    event.preventDefault()
    thumb.setPointerCapture(event.pointerId)
    drag = { pointer: event[coord], offset: owner[offset] }
  }
  thumb.onpointermove = event => {
    if (drag && thumb.hasPointerCapture(event.pointerId)) {
      owner[offset] = drag.offset + (event[coord] - drag.pointer) * scale
    }
  }
  thumb.onlostpointercapture = () => { drag = undefined }
  thumb.onwheel = event => scrollWheel(owner, event, !vertical)

  return {
    remove: () => thumb.remove(),
    dragging: () => !!drag,
    place(left: number, top: number, width: number, height: number, ink: string) {
      // Keep the horizontal thumb within reach even if a long table extends
      // below the window. Its range still reflects the whole scroll container.
      const viewport = vertical ? owner.clientHeight : owner.clientWidth
      const range = (vertical ? owner.scrollHeight : owner.scrollWidth) - viewport
      const thickness = vertical ? thumb.offsetWidth : thumb.offsetHeight
      const gap = thickness / 3
      const track = (vertical ? height : width) - 2 * gap
      if (width <= 2 * gap + thickness || height <= 2 * gap + thickness) {
        thumb.style.visibility = 'hidden'
        return
      }
      const length = Math.min(track, Math.max(thickness * 3, track * viewport / (viewport + range)))
      thumb.style.visibility = range > 0 && length < track ? 'visible' : 'hidden'
      if (range <= 0 || length >= track) return
      scale = range / (track - length)
      const position = Math.min(track - length, Math.max(0, owner[offset] / scale))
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
    let x: ReturnType<typeof showThumb> | undefined
    let y: ReturnType<typeof showThumb> | undefined
    let timer: number
    const resize = new ResizeObserver(layout)
    resize.observe(owner)

    function remove() {
      clearTimeout(timer)
      resize.disconnect()
      x?.remove()
      y?.remove()
      active.delete(owner)
    }
    function extend() {
      clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (x?.dragging() || y?.dragging()) extend()
        else remove()
      }, idleDelay)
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
      if (owner.scrollWidth > width && (page || canScroll.test(css.overflowX)) &&
        css.getPropertyValue('--overlay-scroll-x').trim() !== 'none') x ??= showThumb(owner, false)
      if (owner.scrollHeight > height && (page || canScroll.test(css.overflowY)) &&
        css.getPropertyValue('--overlay-scroll-y').trim() !== 'none') y ??= showThumb(owner, true)
      const start = Math.max(0, left)
      const upper = Math.max(0, top)
      const visibleWidth = Math.min(left + width, root.clientWidth) - start
      const visibleHeight = Math.min(top + height, root.clientHeight) - upper
      x?.place(start, upper, visibleWidth, visibleHeight, ink)
      y?.place(start, upper, visibleWidth, visibleHeight, ink)
    }
    return { update, extend, remove }
  }

  function scrolled(event: Event) {
    const owner = event.target === document ? document.scrollingElement : event.target
    if (!(owner instanceof HTMLElement) || owner instanceof HTMLInputElement) return
    let entry = active.get(owner)
    if (!entry) {
      const style = getComputedStyle(owner)
      if (owner !== document.scrollingElement && !canScroll.test(style.overflowX) && !canScroll.test(style.overflowY)) return
      entry = observe(owner)
      active.set(owner, entry)
    }
    entry.extend()
    layout()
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
