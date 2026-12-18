import { expect, type Locator, type Page } from '@playwright/test'
import { z } from 'zod'

const traceEvent = z.object({
  name: z.string(), ph: z.string(), ts: z.number(), pid: z.number(), tid: z.number(),
  args: z.object({ id: z.string().optional() }),
})
type TraceEvent = z.infer<typeof traceEvent>

const input = 'gantt-wheel'
const covered = 'gantt-covered'
const animation = 'AnimationFrame'
const presentation = 'AnimationFrame::Presentation'

// rAF runs before layout and paint. Use the presentation of the exact frame
// containing our coverage mark, even if an older frame presents in between.
function latency(events: TraceEvent[], count: number) {
  events.sort((a, b) => a.ts - b.ts)
  const inputs = events.filter(event => event.name === input)
  const marks = events.filter(event => event.name === covered)
  expect(inputs).toHaveLength(count)
  expect(marks).toHaveLength(count)
  return marks.map((mark, index) => {
    const sameThread = (event: TraceEvent) => event.pid === mark.pid && event.tid === mark.tid
    const frame = events.filter(event => sameThread(event) && event.name === animation &&
      event.ph === 'b' && event.ts <= mark.ts).at(-1)
    const id = frame?.args.id
    const shown = id && events.find(event => event.pid === mark.pid && event.name === presentation &&
      event.ts >= mark.ts && event.args.id === id)
    if (!shown) throw new Error('Missing presentation time for Gantt jump ' + index)
    const start = inputs[index].ts
    expect(start).toBeLessThanOrEqual(mark.ts)
    return { readyMs: Math.round((mark.ts - start) / 1000), presentedMs: Math.round((shown.ts - start) / 1000) }
  })
}

export async function measureTimelineJumps(page: Page, pane: Locator, jumps: number[]) {
  const box = (await pane.boundingBox())!
  await page.mouse.move(box.x + 120, box.y + 48)
  const height = await pane.evaluate((el, { input, covered }) => {
    // Both panes share the page's performance timeline. The second pane
    // must wait for its own frames, even when the first made as many jumps.
    performance.clearMarks(input)
    performance.clearMarks(covered)
    el.scrollTop = 0
    return el.scrollHeight
  }, { input, covered })
  await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBe(0)
  const trace = await page.context().newCDPSession(page)
  const events: TraceEvent[] = []
  const names = new Set([input, covered, animation, presentation])
  trace.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) if (names.has(event.name)) events.push(traceEvent.parse(event))
  })
  await trace.send('Tracing.start', { categories: 'blink.user_timing,devtools.timeline', transferMode: 'ReportEvents' })
  try {
    for (const [index, dx] of jumps.entries()) {
      const top = index % 2 !== 0
      // Register before sending either wheel input. A synchronous horizontal
      // refill can block delivery of the vertical event for an entire frame.
      await pane.evaluate((el, { input, covered, top }) => {
        const labels = el.closest('.crm-calendar')!.querySelector('.calendar-timeline-body:has(.calendar-timeline-cell)')!
        function filled(host: Element, selector: string) {
          const rows = host.querySelectorAll(selector)
          const edge = top ? rows[0] : rows[rows.length - 1]
          if (!edge) return false
          const box = host.getBoundingClientRect()
          const row = edge.getBoundingClientRect()
          return top ? row.top <= box.top + 1 && row.bottom > box.top : row.bottom >= box.bottom - 1 && row.top < box.bottom
        }
        const atEnd = () => top ? el.scrollTop === 0 : el.scrollTop + el.clientHeight >= el.scrollHeight - 1
        function check() {
          if (atEnd() && Math.abs(labels.scrollTop - el.scrollTop) <= 1 &&
            filled(labels, top ? '.calendar-category, [role=rowheader][data-resource-id]' : '[role=rowheader][data-resource-id]') &&
            filled(el, top ? '.calendar-category-lane, .calendar-timeline-lane' : '.calendar-timeline-lane')) {
            performance.mark(covered)
          } else requestAnimationFrame(check)
        }
        function start(event: Event) {
          if (!(event instanceof WheelEvent) || !event.deltaY) return
          el.removeEventListener('wheel', start, true)
          performance.mark(input, { startTime: event.timeStamp })
          requestAnimationFrame(check)
        }
        el.addEventListener('wheel', start, { passive: true, capture: true })
      }, { input, covered, top })
      if (dx) await page.mouse.wheel(dx * box.width, 0)
      await page.mouse.wheel(0, top ? -height : height)
      await page.waitForFunction(({ covered, index }) => performance.getEntriesByName(covered).length > index,
        { covered, index }, { timeout: 3000 })
    }
    // Chromium reports presentation asynchronously. A new rAF may start
    // while the preceding compositor frame is still awaiting a timestamp.
    await page.evaluate(async () => {
      for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame)
    })
  } finally {
    const finished = new Promise<void>(resolve => trace.once('Tracing.tracingComplete', () => resolve()))
    await trace.send('Tracing.end')
    await finished
    await trace.detach()
  }
  return latency(events, jumps.length)
}
