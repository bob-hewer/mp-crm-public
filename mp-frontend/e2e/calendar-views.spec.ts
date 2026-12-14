import { expect, test, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const studio = (page: Page, name: string) => page.locator('.calendar-resource').filter({ hasText: name })

async function openCalendar(page: Page, kind: string, title: string) {
  await page.goto('/e2e/components.html?calendar=' + kind)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title)
  const initial = kind === 'standard' ? 'Месяц' : kind === 'resources' ? 'День' : 'Час'
  await expect(button(page, initial)).toHaveAttribute('aria-pressed', 'true')
  await page.evaluate(() => document.fonts.ready)
}

async function selectPeriod(page: Page, name: string) {
  const period = button(page, name)
  await period.click()
  await expect(period).toHaveAttribute('aria-pressed', 'true')
}

test('standard calendar navigates months, returns to today and switches to the schedule', async ({ page }) => {
  await openCalendar(page, 'standard', 'Обычный календарь')
  const firstDay = page.locator('[data-date]').first()
  const start = (await firstDay.getAttribute('data-date'))!
  await button(page, 'Следующий месяц').click()
  await expect(firstDay).not.toHaveAttribute('data-date', start)
  await button(page, 'Сегодня').click()
  await expect(firstDay).toHaveAttribute('data-date', start)
  await selectPeriod(page, 'Год')
  await expect(button(page, 'По месяцам')).toHaveAttribute('aria-pressed', 'true')
  await selectPeriod(page, 'Неделя')
  await expect(button(page, 'По часам')).toHaveAttribute('aria-pressed', 'true')
  await selectPeriod(page, 'По дням')
  await selectPeriod(page, 'День')
  await expect(button(page, 'По дням')).toHaveAttribute('aria-pressed', 'true')
  await selectPeriod(page, 'Расписание')
  await expect(page.getByRole('listitem').locator('.calendar-event').first()).toBeVisible()
})

test('resource calendar shows the studios side by side and changes the visible range', async ({ page }) => {
  await openCalendar(page, 'resources', 'Календарь ресурсов')
  const first = (await studio(page, 'Студия А').boundingBox())!
  const second = (await studio(page, 'Студия Б').boundingBox())!
  expect(second.x).toBeGreaterThan(first.x)
  await selectPeriod(page, 'Неделя')
  await selectPeriod(page, 'Месяц')
  await expect(page.locator('.calendar-event').first()).toBeVisible()
})

test('a vertical timeline move changes the studio and preserves the time across periods', async ({ page }) => {
  await openCalendar(page, 'timeline', 'Таймлайн ресурсов')
  await expect(page.locator('.mp-gantt')).toHaveCount(0)
  const recording = page.locator('.calendar-event').filter({ hasText: 'Запись вокала' })
  const checkBooking = async (resource: string) => {
    await expect(recording).toHaveCount(1)
    await recording.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Запись вокала')
    await expect(dialog).toContainText(resource)
    await expect(dialog).toContainText('10:00')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  }
  await checkBooking('Студия А')
  await recording.hover()
  const event = (await recording.boundingBox())!
  const target = (await studio(page, 'Студия Б').boundingBox())!
  const x = event.x + event.width / 2
  await page.mouse.move(x, event.y + event.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, target.y + target.height / 2, { steps: 16 })
  await page.mouse.up()
  await checkBooking('Студия Б')
  await selectPeriod(page, 'Неделя')
  await page.getByRole('radio', { name: 'English' }).click()
  await expect(button(page, 'Week')).toHaveAttribute('aria-pressed', 'true')
  await expect(studio(page, 'Studio B')).toBeVisible()
  await page.getByRole('radio', { name: 'Русский' }).click()
  await selectPeriod(page, 'Час')
  await checkBooking('Студия Б')
})

// Measure the mounted cells themselves. The toolbar date can be correct even
// when Scheduler is still displaying its old scroll position.
async function centerErrorInPixels(page: Page, expected: number, anchor?: number) {
  return page.locator('.calendar-timeline-slot').evaluateAll((slots, { instant, anchor }) => {
    let owner = slots[0]?.parentElement
    while (owner && !/auto|scroll/.test(getComputedStyle(owner).overflowX)) owner = owner.parentElement
    if (!owner) return Infinity
    const center = anchor ?? (owner.getBoundingClientRect().left + owner.clientWidth / 2)
    const timings = slots.map(slot => {
      const value = slot.getAttribute('data-date')!
      return Date.parse(value.length === 10 ? value + 'T00:00:00' : value)
    })
    const i = timings.findIndex((date, index) => date <= instant && timings[index + 1] > instant)
    if (i < 0) return Infinity
    const rect = slots[i].getBoundingClientRect()
    const fraction = (instant - timings[i]) / (timings[i + 1] - timings[i])
    return Math.abs(rect.left + rect.width * fraction - center)
  }, { instant: expected, anchor })
}

for (const [kind, title] of [['gantt', 'Гантт'], ['timeline', 'Таймлайн ресурсов']]) {
  test(title + ' zooms under the pointer and pans by middle button only over the time grid', async ({ page }) => {
    await page.setViewportSize({ width: 1240, height: 550 })
    await openCalendar(page, kind, title)
    const body = page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)')
    const grid = (await body.boundingBox())!
    const now = await page.evaluate(() => new Date().setHours(12, 0, 0, 0))
    const slotsOnScreen = () => body.evaluate(el =>
      el.clientWidth / el.querySelector('.calendar-timeline-slot')!.getBoundingClientRect().width)
    const settled = async (count: number) => {
      await expect.poll(slotsOnScreen).toBeCloseTo(count, 1)
      await expect.poll(() => centerErrorInPixels(page, now)).toBeLessThan(1.1)
    }
    await settled(24)
    const outside = page.locator('.calendar-timeline-cell').first()
    expect(await outside.evaluate(el => el.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, ctrlKey: true, deltaY: 100,
    })))).toBe(true)
    const pivot = Math.round(grid.x + grid.width * 0.81)
    const pointed = now + (pivot - grid.x - grid.width / 2) * 86400000 / grid.width
    await page.mouse.move(pivot, grid.y + 35)
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, 100)
    await expect.poll(slotsOnScreen).toBeCloseTo(32.4, 1)
    await expect.poll(() => centerErrorInPixels(page, pointed, pivot)).toBeLessThan(0.1)
    await page.mouse.wheel(0, -100)
    await settled(24)
    await page.keyboard.up('Control')

    // Coalesced wheel events can cross several calendar steps before the next paint.
    const burst = async (ticks: number) => body.evaluate((el, count) => {
      const cursor = el.getBoundingClientRect().x + el.getBoundingClientRect().width / 2
      for (let i = 0; i < Math.abs(count); i++) {
        el.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, ctrlKey: true, clientX: cursor, deltaY: Math.sign(count) * 100,
        }))
      }
    }, ticks)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    for (const [ticks, name, count] of [[4, 'День', 1.35 ** 4], [7, 'Неделя', 1.35 ** 11 / 7],
      [6, 'Месяц', 1.35 ** 17 * 12 / 365.25], [20, 'Год', 5], [-30, 'Час', 24]] as const) {
      await burst(ticks)
      await expect(button(page, name)).toHaveAttribute('aria-pressed', 'true')
      await settled(count)
      if (name === 'Год') {
        const year = new Date(now).getFullYear()
        const range = page.locator('.calendar-timeline-header[data-date]').filter({ hasText: /^\d{4}–\d{4}$/ })
        await expect(range).toHaveText(`${year - 2}–${year + 2}`)
        const step = (await page.locator('.calendar-timeline-slot').first().boundingBox())!.width
        await page.mouse.wheel(Math.round(step), 0)
        await expect(range).toHaveText(`${year - 1}–${year + 3}`)
        await page.mouse.wheel(-Math.round(step), 0)
        await settled(count)
      }
    }

    const event = page.locator('.calendar-event').filter({ hasText: 'Запись вокала' })
    const before = (await event.boundingBox())!
    const position = () => body.evaluate(el => [el.scrollLeft, el.scrollTop])
    const [left, top] = await position()
    const x = before.x + before.width / 2
    const y = before.y + before.height / 2
    const dy = await body.evaluate(el => Math.min(56, el.scrollHeight - el.clientHeight))
    if (kind === 'gantt') expect(dy).toBeGreaterThan(0)
    await page.mouse.move(x, y)
    await page.mouse.down({ button: 'middle' })
    await expect(body).toHaveCSS('cursor', 'grabbing')
    await page.mouse.move(x - 84, y - dy, { steps: 10 })
    await expect.poll(position).toEqual([left + 84, top + dy])
    await page.mouse.move(x, y, { steps: 6 })
    await page.mouse.up({ button: 'middle' })
    await expect.poll(position).toEqual([left, top])
    await expect(body).not.toHaveAttribute('data-panning')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect.poll(async () => (await event.boundingBox())!.x).toBeCloseTo(before.x)
  })

  test(title + ' grabs the time header and keeps the selected instant under the hand', async ({ page }) => {
    await openCalendar(page, kind, title)
    const header = page.locator('[data-timeline-canvas=header]')
    const body = page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)')
    const grid = (await body.boundingBox())!
    const x = Math.round(grid.x + grid.width * 0.3)
    const y = grid.y - 14
    const instant = await page.evaluate(() => new Date().setHours(12, 0, 0, 0)) +
      (x - grid.x - grid.width / 2) * 86400000 / grid.width
    const anchored = (px: number) => expect.poll(() => centerErrorInPixels(page, instant, px)).toBeLessThan(0.5)
    const count = () => body.evaluate(el =>
      el.getBoundingClientRect().width / el.querySelector('.calendar-timeline-slot')!.getBoundingClientRect().width)
    await page.mouse.move(x, y)
    await expect(header).toHaveCSS('cursor', 'grab')
    await page.mouse.down()
    await page.mouse.move(x + 54, y, { steps: 4 })
    await anchored(x + 54)
    await page.mouse.move(x + 54, y - 10, { steps: 4 })
    await expect.poll(count).toBeCloseTo(24 * 2 ** (10 / 80), 1)
    await anchored(x + 54)
    await page.mouse.move(x + 30, y - 114, { steps: 8 })
    await expect(button(page, 'День')).toHaveAttribute('aria-pressed', 'true')
    await anchored(x + 30)
    await page.mouse.move(x - 15, y + 32, { steps: 12 })
    await expect(button(page, 'Час')).toHaveAttribute('aria-pressed', 'true')
    await expect(body.locator('.calendar-timeline-slot').first()).toHaveCSS('cursor', 'grabbing')
    await anchored(x - 15)
    await page.mouse.up()
    await expect(header).toHaveCSS('cursor', 'grab')
    await expect(page.locator('.crm-calendar')).not.toHaveAttribute('data-panning')
    await anchored(x - 15)
    await expect.poll(count).toBeCloseTo(24, 1)
    // Fine wheel deltas are not rounded away. Clicking the already active
    // step restores the preset without losing the panned centre.
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, 12)
    await page.keyboard.up('Control')
    await expect.poll(count).toBeCloseTo(24 * 1.35 ** 0.12, 1)
    await selectPeriod(page, 'Час')
    await expect.poll(count).toBeCloseTo(24, 1)
  })

  test(title + ' keeps both resize grips visible and highlights only the hovered edge', async ({ page }) => {
    await openCalendar(page, kind, title)
    const bar = page.locator('.calendar-timeline-lane .calendar-event').filter({ hasText: 'Запись вокала' })
    const grips = bar.locator('.calendar-timeline-grip')
    const label = bar.locator('.calendar-event-title')
    const lane = page.locator('.calendar-timeline-lane').filter({ hasText: 'Запись вокала' })
    const row = (await lane.boundingBox())!
    const original = (await bar.boundingBox())!
    const text = (await label.boundingBox())!
    expect(text.x - original.x).toBeCloseTo(8)
    expect(original.height).toBe(kind === 'gantt' ? 28 : 40)
    expect(Math.abs(original.y + original.height / 2 - row.y - (row.height - 1) / 2)).toBeLessThan(0.1)
    await expect(grips).toHaveCount(2)
    await expect(grips.first()).toBeVisible()
    await expect(grips.last()).toBeVisible()
    const idle = await grips.first().evaluate(el => getComputedStyle(el).backgroundColor)
    await bar.hover()
    await expect(grips.first()).toHaveCSS('background-color', idle)
    await expect(grips.last()).toHaveCSS('background-color', idle)
    expect(await label.boundingBox()).toEqual(text)
    const halfHour = (await page.locator('.calendar-timeline-slot').first().boundingBox())!.width / 2
    for (const index of [0, 1]) {
      await bar.hover()
      const grip = (await grips.nth(index).boundingBox())!
      const before = (await bar.boundingBox())!
      expect(grip.width).toBe(5)
      expect(grip.height).toBe(before.height)
      expect(grip.x).toBeCloseTo(index ? before.x + before.width - grip.width : before.x)
      const x = grip.x + grip.width / 2
      const y = grip.y + grip.height / 2
      await page.mouse.move(x, y)
      await expect(grips.nth(index)).not.toHaveCSS('background-color', idle)
      await expect(grips.nth(1 - index)).toHaveCSS('background-color', idle)
      await page.mouse.down()
      await page.mouse.move(x + halfHour, y, { steps: 10 })
      await page.mouse.up()
      await expect(bar).toHaveCount(1)
      await expect.poll(async () => (await bar.boundingBox())!.width)
        .toBeCloseTo(index ? original.width : original.width - halfHour, 0)
    }
    await page.mouse.move(4, 4)
    await expect(grips.last()).toHaveCSS('background-color', idle)
    await expect(grips.last()).toBeVisible()
    expect(await lane.boundingBox()).toEqual(row)
    await bar.click()
    await expect(page.getByRole('dialog')).toContainText(kind === 'gantt' ? '10:30–12:30' : '10:30–13:30')
  })

  test(title + ' virtualizes time steps and continues beyond the original window', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await openCalendar(page, kind, title)
    const slots = page.locator('.calendar-timeline-slot')
    const first = async () => (await slots.first().getAttribute('data-date'))!
    const label = kind === 'gantt' ? page.locator('[role="rowheader"][data-resource-id=vocal]') : studio(page, 'Студия А')
    const body = page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)')
    const gridTop = (await body.boundingBox())!.y
    const shortEvent = page.locator('.calendar-event').filter({ hasText: /^Запись вокала/ })
    let lastWidth = await shortEvent.evaluate(el => el.getBoundingClientRect().width)
    const start = await first()
    const original = (await label.boundingBox())!
    for (const [period, unit, count] of [
      ['День', 'Date', 1], ['Неделя', 'Date', 7], ['Месяц', 'Month', 1], ['Год', 'FullYear', 1], ['Час', 'Hours', 1],
    ] as const) {
      await selectPeriod(page, period)
      await expect(label).toBeVisible()
      expect((await body.boundingBox())!.y).toBe(gridTop)
      expect(await page.locator('.calendar-timeline-header[data-date]').evaluateAll(headers =>
        new Set(headers.map(el => el.getBoundingClientRect().top)).size)).toBe(2)
      await expect(page.locator('.calendar-event').first()).toBeVisible()
      expect(await slots.count()).toBeLessThan(40)
      const width = await shortEvent.evaluate(el => el.getBoundingClientRect().width)
      if (period !== 'Час') expect(width).toBeLessThan(lastWidth)
      if (period === 'Год') expect(width).toBeLessThan(1)
      lastWidth = width
      const next = new Date(await first())
      next[`setUTC${unit}`](next[`getUTC${unit}`]() + count)
      expect(+new Date((await slots.nth(1).getAttribute('data-date'))!)).toBe(+next)
    }
    await expect.poll(first).toBe(start)
    await button(page, 'Следующий час').click()
    await expect.poll(async () => Date.parse(await first()) - Date.parse(start)).toBe(3600000)
    await button(page, 'Предыдущий час').click()
    await expect.poll(first).toBe(start)
    const heading = page.getByRole('heading', { level: 2 })
    const today = await heading.innerText()
    const grid = (await page.locator('.crm-calendar').boundingBox())!
    const hoverScale = () => page.mouse.move(grid.x + grid.width * 0.75, original.y + 12)
    const hour = (await slots.first().boundingBox())!.width
    const initial = await page.evaluate(() => new Date().setHours(12, 0, 0, 0))
    const offset = 37
    await hoverScale()
    await page.mouse.wheel(offset * hour, 0)
    const centered = async (target: number) =>
      expect.poll(() => centerErrorInPixels(page, target)).toBeLessThan(1.1)
    const scrolled = initial + offset * 3600000
    await centered(scrolled)
    for (const scale of ['Месяц', 'Неделя', 'Год', 'День', 'Час']) {
      await selectPeriod(page, scale)
      await centered(scrolled)
    }
    await button(page, 'Сегодня').click()
    await centered(await page.evaluate(() => Date.now()))
    await hoverScale()
    for (const days of [9, 18]) {
      await page.mouse.wheel(40000, 0)
      await expect.poll(async () => Date.parse(await first()) - Date.parse(start)).toBeGreaterThan(days * 86400000)
      await expect(heading).not.toHaveText(today)
      expect((await label.boundingBox())!.x).toBeCloseTo(original.x)
    }
    const far = await first()
    await page.mouse.wheel(-40000, 0)
    await expect.poll(async () => Date.parse(await first())).toBeLessThan(Date.parse(far) - 8 * 86400000)
    await button(page, 'Сегодня').click()
    await centered(await page.evaluate(() => Date.now()))
    expect(errors).toEqual([])
  })
}

test('Gantt scrolls both panes with a single vertical thumb on the time pane', async ({ page }) => {
  await page.setViewportSize({ width: 1240, height: 550 })
  await openCalendar(page, 'gantt', 'Гантт')
  const body = page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)')
  const grid = (await body.boundingBox())!
  await page.mouse.move(grid.x - 68, grid.y + 75)
  await page.mouse.wheel(0, 80)
  await expect.poll(() => page.locator('.calendar-timeline-body').evaluateAll(panes =>
    panes.map(pane => pane.scrollTop))).toEqual([80, 80])
  const thumb = page.locator('[data-scroll-thumb=vertical]')
  await expect(thumb).toHaveCount(1)
  expect((await thumb.boundingBox())!.x).toBeGreaterThan(grid.x + grid.width - 18)
})

test('Gantt keeps labels at native width and anchored to their cell or bar while zooming', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const samples = await page.locator('.crm-calendar').evaluate(async root => {
    const canvas = root.querySelector<HTMLElement>('[data-timeline-canvas=body]')!
    const pane = canvas.parentElement!
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    function textRect(element: Element) {
      const range = document.createRange()
      range.selectNodeContents(element)
      return range.getBoundingClientRect()
    }
    function measure() {
      const bar = root.querySelector('.calendar-timeline-lane[data-resource-id=recording] .calendar-event')!
      const title = textRect(bar.querySelector('.calendar-event-title')!)
      const cell = root.querySelector('.calendar-timeline-slot[data-date$="T11:00:00"]')!.getBoundingClientRect()
      const label = textRect(root.querySelector('.calendar-timeline-header[data-date$="T11:00:00"] .calendar-timeline-label')!)
      const rect = bar.getBoundingClientRect()
      return [title.width, title.left - rect.left, title.top - rect.top, label.width, label.top,
        label.left + label.width / 2 - cell.left - cell.width / 2, rect.width]
    }
    const result = [measure()]
    const x = pane.getBoundingClientRect().left + pane.clientWidth * 0.6
    pane.dispatchEvent(new WheelEvent('wheel', { clientX: x, ctrlKey: true, deltaY: 64, cancelable: true, bubbles: true }))
    for (let i = 0; i < 30 && !canvas.style.getPropertyValue('--timeline-scale'); i++) await frame()
    for (let i = 0; i < 45; i++) {
      result.push(measure())
      if (!canvas.style.getPropertyValue('--timeline-scale')) break
      await frame()
    }
    return result
  })
  expect(samples.length).toBeGreaterThan(2)
  expect(samples[0][6]).toBeGreaterThan(samples.at(-1)![6])
  for (const sample of samples) {
    for (let i = 0; i < 6; i++) expect(sample[i]).toBeCloseTo(samples[0][i], 1)
  }
})

test('Gantt keeps ports and milestones at fixed size throughout animated zoom', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  await selectPeriod(page, 'Месяц')
  const pane = page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)')
  const samples = await pane.evaluate(async el => {
    const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const x = el.getBoundingClientRect().left + el.clientWidth / 2
    const canvas = el.querySelector<HTMLElement>('[data-timeline-canvas=body]')!
    el.dispatchEvent(new WheelEvent('wheel', { clientX: x, bubbles: true, cancelable: true, ctrlKey: true, deltaY: 100 }))
    for (let i = 0; i < 30 && !canvas.style.getPropertyValue('--timeline-scale'); i++) await nextFrame()
    const bounds = (selector: string) => el.querySelector(selector)!.getBoundingClientRect()
    const positions = []
    for (let i = 0; i < 45; i++) {
      const port = bounds('[data-task=vocal][data-side=start]')
      const bar = bounds('.calendar-timeline-lane[data-resource-id=vocal] .calendar-event')
      const milestone = bounds('[data-milestone=takesReady]')
      const handle = bounds('[data-task=takesReady][data-side=finish]')
      const input = bounds('[data-task=takesReady][data-side=start]')
      const link = el.querySelector<SVGPathElement>('[data-from=vocal][data-to=takesReady]')!
      const tip = link.getPointAtLength(link.getTotalLength()).matrixTransform(link.getScreenCTM()!)
      positions.push([port.width, port.right - bar.left, milestone.width, handle.left - milestone.right,
        bar.width, input.left + input.width / 2 - tip.x, link.getScreenCTM()!.a])
      if (!canvas.style.getPropertyValue('--timeline-scale')) break
      await nextFrame()
    }
    return positions
  })
  expect(samples.length).toBeGreaterThan(1)
  for (const [width, gap, diamond, spacing, , arrowGap, arrowScale] of samples) {
    expect(width).toBeCloseTo(14, 1)
    expect(gap).toBeCloseTo(0, 1)
    expect(diamond).toBeCloseTo(29, 1)
    expect(spacing).toBeCloseTo(-0.5, 1)
    expect(arrowGap).toBeCloseTo(4, 1)
    expect(arrowScale).toBeCloseTo(1, 3)
  }
  expect(samples[0][4]).toBeGreaterThan(samples.at(-1)![4])
})

test('Gantt keeps a task, its assignee and due time on one row and folds the entire branch', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const cells = page.locator('.calendar-timeline-cell[data-resource-id=vocal]')
  await expect(cells).toHaveCount(3)
  await expect(cells.nth(0)).toHaveText('Запись вокала')
  await expect(cells.nth(1)).toHaveText('Тимур Орлов')
  await expect(cells.nth(2)).toContainText('12:00')
  const top = (await cells.first().boundingBox())!.y
  for (const cell of await cells.all()) expect((await cell.boundingBox())!.y).toBe(top)
  const stage = page.locator('[data-resource-id=recording][role=rowheader]')
  const root = page.locator('.calendar-timeline-cell[data-resource-id=recording]')
  await expect(root.nth(1)).toHaveText('Максим Котов')
  await expect(root.nth(2)).toContainText('14:30')
  const rootPort = page.locator('[data-task=postproduction][data-side=start]')
  const port = (await rootPort.boundingBox())!
  const clearance = await page.locator('[data-from=takesReady][data-to=mixing]').evaluate((el, point) => {
    const path = el as SVGPathElement
    const matrix = path.getScreenCTM()!
    let closest = Infinity
    for (let i = 0; i < path.getTotalLength(); i++) {
      const p = path.getPointAtLength(i).matrixTransform(matrix)
      closest = Math.min(closest, Math.hypot(p.x - point.x, p.y - point.y))
    }
    return closest
  }, { x: port.x + port.width / 2, y: port.y + port.height / 2 })
  expect(clearance).toBeGreaterThan(8)
  await stage.getByRole('button').click()
  const rootCenter = await page.evaluate(() => new Date().setHours(11, 15, 0, 0))
  await expect.poll(() => centerErrorInPixels(page, rootCenter)).toBeLessThan(1.1)
  await expect(cells).toHaveCount(3)
  await stage.locator('.calendar-stage-expander').click()
  await expect(page.locator('.calendar-timeline-lane[data-resource-id=recording] .calendar-event')).toBeVisible()
  await expect(cells).toHaveCount(0)
  await expect(page.locator('[data-from=vocal]')).toHaveCount(0)
  await expect(page.locator('[data-milestone=takesReady]')).toHaveCount(0)
  await stage.getByRole('button').press('ArrowRight')
  await expect(cells).toHaveCount(3)
  await expect(page.locator('[data-from=vocal]')).toHaveCount(1)
  const centerOn = async (when: number) => expect.poll(() => centerErrorInPixels(page, when)).toBeLessThan(1.1)
  await page.locator('.calendar-timeline-cell[data-resource-id=arrangement]').first().click()
  await expect(page.locator('[data-task=vocal]')).toHaveCount(0)
  await cells.first().getByRole('button').press('Enter')
  await centerOn(await page.evaluate(() => new Date().setHours(11, 0, 0, 0)))
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.locator('.calendar-event').filter({ hasText: 'Запись вокала' }).click()
  await expect(page.getByRole('dialog')).toContainText('Тимур Орлов')
  await page.keyboard.press('Escape')
  await page.locator('.calendar-timeline-cell[data-resource-id=takesReady]').nth(1).click()
  await centerOn(await page.evaluate(() => new Date().setHours(14, 30, 0, 0)))
})

test('Gantt navigates to a fourth-level task and folds just its parent branch', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 1130 })
  await openCalendar(page, 'gantt', 'Гантт')
  const row = (id: string) => page.locator('.calendar-timeline-cell[data-resource-id=' + id + ']')
  for (const id of ['release', 'video', 'videoEditing', 'colorGrade']) {
    await expect(row(id)).toHaveCount(3)
    await expect(row(id).nth(1)).not.toBeEmpty()
    await expect(row(id).nth(2).locator('time')).toBeVisible()
  }
  await row('colorGrade').first().getByRole('button').click()
  const center = await page.evaluate(() => {
    const date = new Date()
    date.setDate(date.getDate() + 17)
    return date.setHours(12, 0, 0, 0)
  })
  await expect.poll(() => centerErrorInPixels(page, center)).toBeLessThan(1.1)
  await expect(page.locator('.calendar-timeline-lane[data-resource-id=colorGrade] .calendar-event')).toBeVisible()
  await row('videoEditing').first().locator('.calendar-stage-expander').click()
  await expect(row('colorGrade')).toHaveCount(0)
  await expect(row('videoEditing')).toHaveCount(3)
  await expect(row('promotion')).toHaveCount(3)
  await row('videoEditing').first().getByRole('button').press('ArrowRight')
  await expect(row('colorGrade')).toHaveCount(3)
  await expect.poll(() => centerErrorInPixels(page, center)).toBeLessThan(1.1)
})

test('links to offscreen predecessors and successors continue beyond the virtual canvas', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const incoming = page.locator('[data-from=demo][data-to=drums]')
  await expect(page.locator('[data-task=demo]')).toHaveCount(0)
  await expect(incoming).toHaveAttribute('d', /^M-.*Q/)
  const outgoing = page.locator('[data-from=masterReady][data-to=artwork]')
  // Keep the source in view and the next-day target outside even the overscan.
  await page.locator('.calendar-timeline-cell[data-resource-id=mixing]').first().click()
  await expect(page.locator('[data-task=artwork]')).toHaveCount(0)
  await expect(outgoing).toHaveCount(1)
  expect(await outgoing.evaluate(el => {
    const path = el as SVGPathElement
    return path.getPointAtLength(path.getTotalLength()).x > path.ownerSVGElement!.viewBox.baseVal.width
  })).toBe(true)
  await page.locator('[data-resource-id=release][role=rowheader] button').press('ArrowLeft')
  await expect(outgoing).toHaveCount(0)
})

test('Gantt anchors deadlines and ports to the same scale while dragging and changing the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 680 })
  await openCalendar(page, 'gantt', 'Гантт')
  const bar = page.locator('.calendar-event').filter({ hasText: 'Запись вокала' })
  const finish = page.locator('[data-task="vocal"][data-side="finish"]')
  const reserve = page.locator('[data-deadline="vocal"]')
  const line = reserve.locator('.mp-gantt-deadline')
  const rect = async (target: typeof bar) => (await target.boundingBox())!
  const right = async (target: typeof bar) => (await rect(target)).x + (await rect(target)).width
  const aligned = async (afterDeadline = false) => {
    // When the reserve is narrower than a port, the port clears the red handle.
    const anchor = afterDeadline ? reserve : bar
    await expect.poll(async () => Math.abs((await rect(finish)).x - await right(anchor))).toBeLessThan(0.1)
    const port = await rect(finish)
    const event = await rect(bar)
    const fill = await rect(reserve)
    expect(fill.x).toBeCloseTo(event.x)
    expect(fill.y).toBe(event.y)
    expect(fill.height).toBe(event.height)
    expect(Math.abs(port.y + port.height / 2 - event.y - event.height / 2)).toBeLessThan(1.5)
  }
  await expect(line).toBeVisible()
  await aligned()
  const atDeadline = await right(line)
  const before = await rect(bar)
  const slack = await right(reserve) - await right(bar)
  const link = page.locator('[data-from="vocal"][data-to="takesReady"]')
  const move = async (hours: number) => {
    const path = await link.getAttribute('d')
    const port = await rect(finish)
    const event = await rect(bar)
    const x = event.x + event.width / 2
    const y = event.y + event.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + hours * event.width / 2, y, { steps: 15 })
    if (hours === 1) {
      await expect(link).not.toHaveAttribute('d', path!)
      expect((await rect(finish)).x - port.x).toBeCloseTo(event.width / 2, 0)
      expect(await right(line)).toBeCloseTo(atDeadline, 0)
    }
    await page.mouse.up()
    // FullCalendar retires its drag mirror after the pointerup frame.
    await expect(bar).toHaveCount(1)
  }
  await move(1)
  await expect(page.locator('.calendar-timeline-cell[data-resource-id=vocal] time')).toContainText('13:00')
  const originalCenter = await page.evaluate(() => new Date().setHours(12, 0, 0, 0))
  await expect.poll(() => centerErrorInPixels(page, originalCenter)).toBeLessThan(1.1)
  await expect.poll(async () => (await rect(bar)).x).toBeGreaterThan(before.x + before.width * 0.4)
  await aligned()
  expect(await right(line)).toBeCloseTo(atDeadline, 0)
  expect(await right(reserve) - await right(bar)).toBeLessThan(slack / 2)
  await move(2)
  await bar.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('11:00')
  await expect(dialog).toContainText('13:30')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 790, height: 570 })
  await aligned(true)
  expect(await right(reserve) - await right(bar)).toBeCloseTo((await rect(bar)).width / 4, 1)
  await bar.hover()
  const previous = await rect(bar)
  await page.mouse.wheel(120, 0)
  await expect.poll(async () => (await rect(bar)).x).toBeCloseTo(previous.x - 120, 0)
  await aligned(true)
})

test('dragging a deadline changes the reserve without moving or resizing the task', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const bar = page.locator('.calendar-event').filter({ hasText: 'Запись вокала' })
  const fill = page.locator('[data-deadline=vocal]')
  const handle = fill.getByRole('button')
  await expect(bar).toHaveCSS('background-image', 'none')
  await expect(bar).toHaveCSS('border-left-width', '0px')
  const before = (await bar.boundingBox())!
  const reserve = (await fill.boundingBox())!
  const x = reserve.x + reserve.width
  const y = reserve.y + reserve.height / 2
  const hour = (await page.locator('.calendar-timeline-slot').first().boundingBox())!.width
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + hour, y, { steps: 6 })
  await expect(handle).toHaveAccessibleName(/14:30/)
  expect((await fill.boundingBox())!.width).toBeCloseTo(reserve.width + hour, 1)
  await page.mouse.up()
  await handle.press('ArrowLeft')
  await expect(handle).toHaveAccessibleName(/14:00/)
  await handle.click()
  await expect(page.getByRole('dialog')).toContainText('14:00')
  await page.keyboard.press('Escape')
  expect(await bar.boundingBox()).toEqual(before)
  for (let i = 0; i < 5; i++) await handle.press('ArrowLeft')
  await expect(handle).toHaveAccessibleName(/12:00/)
  expect(await fill.boundingBox()).toEqual(before)
})

test('Gantt moves a milestone as a point and edits finish-to-start links with pointer and keyboard', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const point = page.locator('[data-milestone="takesReady"]')
  const from = page.locator('[data-task="drums"][data-side="finish"]')
  const to = page.locator('[data-task="mixing"][data-side="start"]')
  const link = page.locator('[data-from="drums"][data-to="mixing"]')
  await expect(point).toBeVisible()
  const matchingFill = async () => {
    const bar = page.locator('.calendar-timeline-lane[data-resource-id=postproduction] .calendar-event')
    const fill = await bar.evaluate(el => getComputedStyle(el).backgroundColor)
    await expect(point.locator('rect')).toHaveCSS('fill', fill)
  }
  await matchingFill()
  const first = page.locator('[data-from="vocal"][data-to="takesReady"]')
  const other = page.locator('[data-from="guitars"][data-to="takesReady"]')
  await expect(first).toHaveCount(1)
  await first.press('Enter')
  await expect(first).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: /Удалить связь от «Запись вокала»/ }).click()
  await expect(first).toHaveCount(0)
  await expect(other).toHaveCount(1)
  await page.locator('[data-task="vocal"][data-side="finish"]').click()
  await page.locator('[data-task="takesReady"][data-side="start"]').click()
  await expect(first).toHaveCount(1)
  const a = (await from.boundingBox())!
  const b = (await to.boundingBox())!
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(b.x, b.y + b.height / 2, { steps: 12 })
  await expect(to).toHaveAttribute('data-drop', 'allowed')
  await expect(link).toHaveCount(0)
  await page.mouse.up()
  await expect(to).not.toHaveAttribute('data-drop')
  await expect(link).toHaveCount(1)
  await link.press('Delete')
  await expect(link).toHaveCount(0)
  await from.press('Enter')
  await to.press('Enter')
  await expect(link).toHaveCount(1)
  await page.locator('[data-task="mixing"][data-side="finish"]').click()
  await page.locator('[data-task="drums"][data-side="start"]').click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.locator('[data-from="mixing"][data-to="drums"]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('alert')).toHaveCount(0)
  const before = (await point.boundingBox())!
  const vocal = page.locator('.calendar-event').filter({ hasText: 'Запись вокала' })
  expect(before.height).toBe((await vocal.boundingBox())!.height + 1)
  // The button hitbox was the correct height even when the diamond was too small.
  const shape = await point.locator('rect').evaluate(el => {
    const style = getComputedStyle(el)
    const radius = parseFloat(style.rx)
    const rect = (el as SVGRectElement).getBBox()
    return { radius, height: (rect.height - 2 * radius) * Math.SQRT2 + 2 * radius, rotation: new DOMMatrix(style.transform).b }
  })
  expect(shape.radius).toBeGreaterThan(0)
  expect(shape.radius).toBe(await vocal.evaluate(el => parseFloat(getComputedStyle(el).borderRadius)))
  expect(shape.rotation).toBeCloseTo(Math.SQRT1_2)
  expect(shape.height).toBeCloseTo(before.height, 1)
  const path = await first.getAttribute('d')
  const slot = (await page.locator('.calendar-timeline-slot').first().boundingBox())!.width / 2
  const x = before.x + before.width / 2
  const y = before.y + before.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 0.8 * slot, y, { steps: 10 })
  await expect(first).not.toHaveAttribute('d', path!)
  await expect.poll(async () => (await point.boundingBox())!.x).toBeCloseTo(before.x - slot, 0)
  await page.mouse.up()
  await expect.poll(async () => (await point.boundingBox())!.x).toBeCloseTo(before.x - slot, 0)
  await point.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Веха')
  await expect(dialog).toContainText('14:00')
  await page.keyboard.press('Escape')
  await page.getByRole('radio', { name: 'Тёмная тема' }).click()
  await matchingFill()
  await page.getByRole('radio', { name: 'English' }).click()
  await expect(point).toHaveAccessibleName(/Milestone/)
  await expect(link).toHaveCount(1)
  await button(page, 'Week').click()
  await expect(point).toBeVisible()
  await button(page, 'Hour').click()
  await expect(link).toHaveCount(1)
  await point.click()
  await expect(dialog).toContainText('14:00')
})
