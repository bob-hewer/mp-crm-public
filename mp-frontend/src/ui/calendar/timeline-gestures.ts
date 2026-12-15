// FullCalendar assigns tableBodyClass to both panes. Only the time pane has slots.
function eventPane(target: EventTarget | null) {
  return target instanceof Element
    ? target.closest<HTMLElement>('.calendar-timeline-body:has(.calendar-timeline-slot)') : null
}

type Gesture = {
  wheel: (delta: number, anchor: number) => void
  grab: (anchor: number) => (anchor: number, dy: number, release: boolean) => void
}

export function bindTimelineGestures(host: HTMLElement, gestures: Gesture) {
  const events = new AbortController()
  const capture = { signal: events.signal, capture: true }
  let frame = 0
  let pending = 0
  let anchor = 0
  let pan: { id: number; buttons: number; pane: HTMLElement; move: (x: number, y: number, end: boolean) => void } | undefined

  host.addEventListener('wheel', event => {
    if (!event.ctrlKey || !event.deltaY) return
    const pane = eventPane(event.target)
    if (!pane) return
    event.preventDefault()
    if (pan) return
    // Preserve fine wheel/trackpad input. Express the pointer relative to
    // the centre of the time pane, excluding the fixed task columns.
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 32 :
      event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? pane.clientHeight : 1
    pending += event.deltaY * unit
    const { left, width } = pane.getBoundingClientRect()
    anchor = Math.max(-0.5, Math.min(0.5, (event.clientX - left) / width - 0.5))
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0
      gestures.wheel(pending, anchor)
      pending = 0
    })
  }, { ...capture, passive: false })

  let x = 0
  let y = 0
  function release() {
    if (!pan) return
    const { pane, id, move } = pan
    pan = undefined
    cancelAnimationFrame(frame)
    frame = 0
    move(x, y, true)
    delete host.dataset.panning
    delete pane.dataset.panning
    if (host.hasPointerCapture(id)) host.releasePointerCapture(id)
  }

  host.addEventListener('pointerdown', event => {
    if (pan || !event.isPrimary || !(event.target instanceof Element)) return
    const header = event.button === 0 && event.target.closest<HTMLElement>('[data-timeline-canvas=header]')
    const pane = header || (event.button === 1 && eventPane(event.target))
    if (!pane) return
    event.preventDefault()
    event.stopPropagation()
    cancelAnimationFrame(frame)
    frame = pending = 0
    host.setPointerCapture(event.pointerId)
    host.dataset.panning = ''
    pane.dataset.panning = ''
    const id = event.pointerId
    x = event.clientX
    y = event.clientY
    if (header) {
      const area = host.querySelector<HTMLElement>('[data-timeline-canvas=body]')!.parentElement!
      const { left, width } = area.getBoundingClientRect()
      const startY = y
      const grab = gestures.grab((x - left) / width - 0.5)
      pan = { pane, id, buttons: 1, move: (px, py, end) => grab((px - left) / width - 0.5, py - startY, end) }
    } else {
      let lastX = Math.round(x)
      let lastY = Math.round(y)
      pan = { pane, id, buttons: 4, move(px, py) {
        // Relative deltas survive a virtual-window rebase.
        pane.scrollBy({ left: lastX - Math.round(px), top: lastY - Math.round(py), behavior: 'instant' })
        lastX = Math.round(px)
        lastY = Math.round(py)
      } }
    }
  }, capture)
  host.addEventListener('pointermove', event => {
    if (!pan || event.pointerId !== pan.id) return
    if (!(event.buttons & pan.buttons)) return release()
    x = event.clientX
    y = event.clientY
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0
      pan?.move(x, y, false)
    })
  }, capture)
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    host.addEventListener(type, event => {
      if (event.pointerId === pan?.id) release()
    }, capture)
  }
  window.addEventListener('blur', release, capture)
  return () => {
    events.abort()
    cancelAnimationFrame(frame)
    if (pan) {
      delete host.dataset.panning
      delete pan.pane.dataset.panning
      if (host.hasPointerCapture(pan.id)) host.releasePointerCapture(pan.id)
    }
  }
}
