import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react'

// Keep this frame mounted across draft resets so cancelling or saving also
// animates back to the single row. Only measure the unanimated inner content.
export function EntryFrame({ children, className, ...props }: ComponentPropsWithoutRef<'div'>) {
  const frame = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const host = frame.current!
    const content = body.current!
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let height = content.getBoundingClientRect().height
    let resize: Animation | undefined
    let buttons: Animation[] = []
    let current: Element | null = null
    const stop = () => {
      resize?.cancel()
      for (const button of buttons) button.cancel()
      buttons = []
    }
    // Measure after a row mounts or wraps, before paint. Adjusting height in
    // a ResizeObserver would invalidate the adjacent virtual card viewport.
    const observer = new MutationObserver(() => {
      const next = content.getBoundingClientRect().height
      if (next === height) return
      const previous = resize?.playState === 'running' ? host.getBoundingClientRect().height : height
      const row = content.querySelector('[data-entry-actions]:not([hidden])')
      const opening = row && row !== current
      current = row
      height = next
      stop()
      if (reduced.matches || !previous || !next) return
      resize = host.animate([{ height: previous + 'px' }, { height: next + 'px' }],
        { duration: 150, easing: 'cubic-bezier(.22,.75,.25,1)' })
      if (!opening) return
      const bounds = row.getBoundingClientRect()
      const center = bounds.left + bounds.width / 2
      // Measure the final positions even when the schedule wraps. Fade via
      // filter so the disabled submit button retains its own opacity throughout.
      for (const button of row.querySelectorAll('button')) {
        const rect = button.getBoundingClientRect()
        const offset = center - rect.left - rect.width / 2
        buttons.push(button.animate([
          { transform: 'translateX(' + offset + 'px) scale(.2)', filter: 'opacity(0)' },
          { transform: 'translateX(0) scale(1)', filter: 'opacity(1)' },
        ], { duration: 205, delay: 150, easing: 'cubic-bezier(.2,.85,.25,1.08)', fill: 'backwards' }))
      }
    })
    observer.observe(content, { childList: true, subtree: true, attributeFilter: ['hidden'] })
    reduced.addEventListener('change', stop)
    return () => {
      observer.disconnect()
      reduced.removeEventListener('change', stop)
      stop()
    }
  }, [])
  return <div ref={frame} {...props} className={`min-w-0 overflow-clip ${className ?? ''}`}><div ref={body}>{children}</div></div>
}
