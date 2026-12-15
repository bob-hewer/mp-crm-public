import { act, render } from '@testing-library/react'
import { useRef } from 'react'
import { expect, it, vi } from 'vitest'
import { useTimelineViewport } from './useTimelineViewport'

it('keeps the last drag position when another frame arrives during an hour to day grid change', ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
  onTestFinished(() => { vi.useRealTimers() })
  const today = new Date(2026, 11, 16)
  let timeline!: NonNullable<ReturnType<typeof useTimelineViewport>>
  function Grid() {
    timeline = useTimelineViewport(useRef(null), today, 'ru', 'mpTimelineHour', 'mpTimeline')!
    return <div ref={timeline.host}>
      <div data-timeline-canvas="header" />
      <div data-testid="pane">
        <div data-timeline-canvas="body">
          <div data-testid="row"><div className="calendar-timeline-slot" /></div>
        </div>
      </div>
    </div>
  }
  const { getByTestId, container } = render(<Grid />)
  getByTestId('pane').getBoundingClientRect = () => new DOMRect(0, 0, 1000, 300)
  getByTestId('row').getBoundingClientRect = () => new DOMRect(-300, 0, 1600, 30)
  const header = container.querySelector('[data-timeline-canvas=header]')!
  const pointer = (type: string, clientX: number, clientY: number) => header.dispatchEvent(new PointerEvent(type, {
    bubbles: true, isPrimary: true, buttons: 1, pointerId: 1, clientX, clientY,
  }))
  const grabbed = +timeline.options.mpTimeline.center - 0.2 * 86400000
  act(() => {
    pointer('pointerdown', 300, 150)
    // The first zoom exhausts the hourly buffer. Deliver the next input
    // before React finishes committing the replacement grid.
    pointer('pointermove', 333, 49)
    vi.advanceTimersToNextFrame()
    pointer('pointermove', 330, 36)
    vi.advanceTimersToNextFrame()
  })
  expect(timeline.mode).toBe('mpTimelineDay')
  const { center, visibleSlots } = timeline.options.mpTimeline
  const { scale, pivot, offset } = timeline.transition.motion.read()
  const fraction = (grabbed - +center) / (visibleSlots! * 86400000)
  const projected = (0.5 + pivot + (fraction - pivot) * scale + offset) * 1000
  expect(Math.abs(projected - 330)).toBeLessThan(0.5)
})
