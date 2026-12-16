import { expect, test, type Locator, type Page } from '@playwright/test'
import { measureTimelineJumps } from './timeline-latency'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const calendarSelect = (page: Page, name = 'Период календаря') => page.getByRole('combobox', { name, exact: true })
const studio = (page: Page, name: string) => page.locator('.calendar-resource').filter({ hasText: name })

async function openCalendar(page: Page, kind: string, title: string) {
  await page.goto('/e2e/components.html?calendar=' + kind)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title)
  const initial = kind === 'standard' ? 'Месяц' : 'День'
  await expect(calendarSelect(page)).toHaveText(initial, { useInnerText: true })
  await page.evaluate(() => document.fonts.ready)
}

async function selectPeriod(page: Page, name: string, label?: string) {
  const control = calendarSelect(page, label)
  await control.click()
  await page.getByRole('option', { name, exact: true }).click()
  await expect(control).toHaveText(name, { useInnerText: true })
}

async function expectBalancedTimeColumns(page: Page) {
  const column = page.locator('[role="cell"][data-date] > [role="list"]:has(.calendar-event--timed)').first()
  await expect(column).toBeVisible()
  const margins = await column.evaluate(el => {
    const style = getComputedStyle(el)
    return [style.marginInlineStart, style.marginInlineEnd]
  })
  expect(margins).toEqual(['2px', '2px'])
}

test('standard calendar navigates months, returns to today and switches to the schedule', async ({ page }) => {
  await openCalendar(page, 'standard', 'Обычный календарь')
  const layout = calendarSelect(page, 'Вид календаря')
  const navigation = page.getByRole('group', { name: 'Календарь', exact: true })
  await expect(navigation.getByRole('button')).toHaveCount(3)
  await expect(navigation.getByRole('button').nth(1)).toHaveAccessibleName('Сегодня')
  await layout.click()
  await expect(page.getByRole('option')).toHaveText(['По дням', 'Расписание'])
  await page.keyboard.press('Escape')
  await expect(layout).toBeFocused()
  const firstDay = page.locator('[data-date]').first()
  const start = (await firstDay.getAttribute('data-date'))!
  await button(page, 'Следующий месяц').click()
  await expect(firstDay).not.toHaveAttribute('data-date', start)
  await button(page, 'Сегодня').click()
  await expect(firstDay).toHaveAttribute('data-date', start)
  await selectPeriod(page, 'Год')
  await expect(layout).toHaveText('По месяцам', { useInnerText: true })
  await selectPeriod(page, 'Неделя')
  await expect(layout).toHaveText('По часам', { useInnerText: true })
  await expectBalancedTimeColumns(page)
  await selectPeriod(page, 'По дням', 'Вид календаря')
  await selectPeriod(page, 'День')
  await expect(layout).toHaveText('По дням', { useInnerText: true })
  await button(page, 'Сегодня').click()
  const events = page.getByRole('listitem').locator('.calendar-event:visible')
  const gap = () => events.evaluateAll(([first, second]) =>
    second.getBoundingClientRect().top - first.getBoundingClientRect().bottom)
  await expect(events.nth(1)).toBeVisible()
  const gridGap = await gap()
  expect(gridGap).toBeGreaterThan(0)
  await selectPeriod(page, 'Расписание', 'Вид календаря')
  await expect(page.locator('.calendar-event--list').nth(1)).toBeVisible()
  await expect.poll(gap).toBe(gridGap)
})

test('resource calendar shows the studios side by side and changes the visible range', async ({ page }) => {
  await openCalendar(page, 'resources', 'Календарь ресурсов')
  const first = (await studio(page, 'Студия А').boundingBox())!
  const second = (await studio(page, 'Студия Б').boundingBox())!
  expect(second.x).toBeGreaterThan(first.x)
  await expectBalancedTimeColumns(page)
  await selectPeriod(page, 'Неделя')
  await expectBalancedTimeColumns(page)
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
  await selectPeriod(page, 'Месяц')
  await page.getByRole('radio', { name: 'English' }).click()
  await expect(calendarSelect(page, 'Calendar range')).toHaveText('Month', { useInnerText: true })
  await expect(studio(page, 'Studio B')).toBeVisible()
  await page.getByRole('radio', { name: 'Русский' }).click()
  await selectPeriod(page, 'День')
  await checkBooking('Студия Б')
})

test('resource timeline preserves the original time near the grab point and rejects a night booking', async ({ page }) => {
  await openCalendar(page, 'timeline', 'Таймлайн ресурсов')
  const vocal = page.locator('.calendar-event').filter({ hasText: 'Запись вокала' })
  const initial = (await vocal.boundingBox())!
  const halfHour = initial.width / 6
  const x = initial.x + initial.width / 2
  const y = initial.y + initial.height / 2
  const position = () => expect.poll(async () => (await vocal.boundingBox())!.x)
  await vocal.hover()
  await page.mouse.down()
  await page.mouse.move(x + halfHour, y)
  await position().toBeCloseTo(initial.x + halfHour, 0)
  await page.mouse.move(x + halfHour * 0.6, y)
  await position().toBeCloseTo(initial.x, 0)
  await page.mouse.move(x + halfHour * 0.75, y)
  await page.mouse.up()
  await position().toBeCloseTo(initial.x, 0)
  await vocal.hover()
  await page.mouse.down()
  await page.mouse.move(x - 11 * halfHour, y, { steps: 8 })
  await page.mouse.up()
  await expect(page.getByRole('alert')).toContainText('смену')
  await position().toBeCloseTo(initial.x, 0)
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
    for (const [ticks, name, count] of [[4, 'Неделя', 1.35 ** 4], [7, 'Месяц', 1.35 ** 11 / 7],
      [6, 'Год', 1.35 ** 17 * 12 / 365.25], [20, '5 лет', 5], [-30, 'День', 24]] as const) {
      await burst(ticks)
      await expect(calendarSelect(page)).toHaveText(name, { useInnerText: true })
      await settled(count)
      if (name === '5 лет') {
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

  test(title + ' eases a wheel step near the outer edge even when fresh slots are needed', async ({ page }) => {
    await openCalendar(page, kind, title)
    const grid = page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)')
    const trace = await grid.evaluate(async el => {
      const area = el.getBoundingClientRect()
      const x = area.left + area.width * 0.965
      const samples: number[] = []
      el.dispatchEvent(new WheelEvent('wheel', { clientX: x, ctrlKey: true, deltaY: 110, cancelable: true, bubbles: true }))
      for (let i = 0; i < 32; i++) {
        await new Promise(requestAnimationFrame)
        const slot = el.querySelector('.calendar-timeline-slot')!.getBoundingClientRect()
        samples.push(area.width / slot.width)
      }
      return samples
    })
    const goal = 24 * 1.35 ** 1.1
    expect(trace.at(-1)).toBeCloseTo(goal, 1)
    expect(trace.some(n => n > 24.05 && n < goal - 0.05)).toBe(true)
    for (let i = 1; i < trace.length; i++) expect(trace[i]).toBeGreaterThanOrEqual(trace[i - 1] - 0.05)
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
    await expect(calendarSelect(page)).toHaveText('Неделя', { useInnerText: true })
    await anchored(x + 30)
    await page.mouse.move(x - 15, y + 32, { steps: 12 })
    await expect(calendarSelect(page)).toHaveText('День', { useInnerText: true })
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
    await selectPeriod(page, 'День')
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
    expect(original.height).toBe(28)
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

  test(title + ' formats hourly labels only near the visible window on zoom', async ({ page }) => {
    await openCalendar(page, kind, title)
    await selectPeriod(page, 'Неделя')
    // Count work, not wall time. The hourly buffer contains 21 days, although
    // only one day and its overscan need formatted labels on this transition.
    const counter = await page.evaluateHandle(() => {
      const format = Intl.DateTimeFormat.prototype.formatToParts
      let calls = 0
      Intl.DateTimeFormat.prototype.formatToParts = function (date) {
        calls++
        return format.call(this, date)
      }
      return () => {
        Intl.DateTimeFormat.prototype.formatToParts = format
        return calls
      }
    })
    await selectPeriod(page, 'День')
    const hours = page.locator('.calendar-timeline-header[data-date*="T"]')
    await expect(hours.filter({ hasText: '12:00' }).first()).toBeVisible()
    const calls = await counter.evaluate(stop => stop())
    expect(calls).toBeLessThan(24 * 7)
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
    for (const [period, visible, unit, count] of [
      ['Неделя', 7, 'Date', 1], ['Месяц', 4, 'Date', 7], ['Год', 12, 'Month', 1],
      ['5 лет', 5, 'FullYear', 1], ['День', 24, 'Hours', 1],
    ] as const) {
      await selectPeriod(page, period)
      await expect.poll(() => body.evaluate(el =>
        el.clientWidth / el.querySelector('.calendar-timeline-slot')!.getBoundingClientRect().width)).toBeCloseTo(visible, 1)
      await expect(label).toBeVisible()
      expect((await body.boundingBox())!.y).toBe(gridTop)
      expect(await page.locator('.calendar-timeline-header[data-date]').evaluateAll(headers =>
        new Set(headers.map(el => el.getBoundingClientRect().top)).size)).toBe(2)
      await expect(page.locator('.calendar-event').first()).toBeVisible()
      expect(await slots.count()).toBeLessThan(40)
      const width = await shortEvent.evaluate(el => el.getBoundingClientRect().width)
      if (period !== 'День') expect(width).toBeLessThan(lastWidth)
      if (period === '5 лет') expect(width).toBeLessThan(1)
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
    for (const scale of ['Год', 'Месяц', '5 лет', 'Неделя', 'День']) {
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

test('Gantt projects new slots and tasks while the ruler is held still', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const pane = page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)')
  const stage = page.locator('.calendar-timeline-cell[data-resource-id=recording] .calendar-stage-expander')
  const vocal = page.locator('.calendar-timeline-lane[data-resource-id=vocal] .calendar-event')
  const initial = (await vocal.boundingBox())!.width
  await stage.click()
  await expect(vocal).toHaveCount(0)

  const grid = (await pane.boundingBox())!
  const x = grid.x + grid.width / 2
  await page.mouse.move(x, grid.y - 12)
  await page.mouse.down()
  await page.mouse.move(x, grid.y - 32)
  const factor = 2 ** (-20 / 80)
  const slot = pane.locator('.calendar-timeline-slot').first()
  await expect.poll(async () => (await slot.boundingBox())!.width).toBeCloseTo(grid.width * factor / 24, 1)
  // Mount a child bar and refill the horizontal window without another
  // pointer move. Neither should have to wait for the next zoom frame.
  await stage.evaluate(el => (el as HTMLElement).click())
  await expect(vocal).toHaveCount(1)
  expect((await vocal.boundingBox())!.width).toBeCloseTo(initial * factor, 1)
  const firstFrame = await pane.evaluate(async el => {
    const slots = () => [...el.querySelectorAll('.calendar-timeline-slot')]
    const original = new Set(slots())
    // Scheduler uses the wheel target to choose which pane drives scroll.
    const deltaX = el.clientWidth * 0.65
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX }))
    el.scrollLeft += deltaX
    for (let i = 0; i < 30; i++) {
      await new Promise(requestAnimationFrame)
      const fresh = slots().filter(slot => !original.has(slot))
      if (fresh.length) return fresh.map(slot => slot.getBoundingClientRect().width)
    }
    return []
  })
  expect(firstFrame.length).toBeGreaterThan(0)
  for (const width of firstFrame) expect(width).toBeCloseTo(grid.width * factor / 24, 1)
  await page.mouse.up()
  await expect(page.locator('[style*="--timeline-scale:"]')).toHaveCount(0)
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
    const projecting = () => canvas.querySelector<HTMLElement>('.calendar-timeline-slot')!.style.getPropertyValue('--timeline-scale')
    for (let i = 0; i < 30 && !projecting(); i++) await frame()
    for (let i = 0; i < 45; i++) {
      result.push(measure())
      if (!projecting()) break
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
  await selectPeriod(page, 'Год')
  const pane = page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)')
  const samples = await pane.evaluate(async el => {
    const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const x = el.getBoundingClientRect().left + el.clientWidth / 2
    const canvas = el.querySelector<HTMLElement>('[data-timeline-canvas=body]')!
    el.dispatchEvent(new WheelEvent('wheel', { clientX: x, bubbles: true, cancelable: true, ctrlKey: true, deltaY: 100 }))
    const projecting = () => canvas.querySelector<HTMLElement>('.calendar-timeline-slot')!.style.getPropertyValue('--timeline-scale')
    for (let i = 0; i < 30 && !projecting(); i++) await nextFrame()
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
      if (!projecting()) break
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
  // Centre on 14:30. At 16:00 the following noon can land in the last
  // mounted slot and the target port will exist when its row is buffered.
  await page.locator('.calendar-timeline-cell[data-resource-id=takesReady]').first().click()
  await expect(page.locator('[data-task=masterReady][data-side=finish]')).toBeInViewport()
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
    // The projected edit is replaced by the committed bar.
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
  // Moving past the deadline holds the last possible start for the full duration.
  await expect.poll(async () => right(bar)).toBeCloseTo(await right(reserve), 1)
  expect((await rect(bar)).width).toBeCloseTo(before.width, 1)
  await bar.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('11:30–13:30')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 790, height: 570 })
  await aligned(true)
  expect(await right(reserve)).toBeCloseTo(await right(bar), 1)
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
  await expect(point).toHaveCSS('cursor', 'default')
  const matchingFill = async () => {
    // The milestone shares a board with recording and an assignee with
    // postproduction. Its fill follows the board, including after a move.
    const fill = (id: string) => ganttBar(page, id).evaluate(el => getComputedStyle(el).backgroundColor)
    const board = await fill('recording')
    expect(await fill('postproduction')).not.toBe(board)
    await expect(point.locator('rect')).toHaveCSS('fill', board)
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
  await selectPeriod(page, 'Month', 'Calendar range')
  await expect(point).toBeVisible()
  await selectPeriod(page, 'Day', 'Calendar range')
  await expect(link).toHaveCount(1)
  await point.click()
  await expect(dialog).toContainText('14:00')
})

const ganttBar = (page: Page, id: string) =>
  page.locator(`.calendar-timeline-lane[data-resource-id="${id}"] .calendar-event`)

// Work in units of the active grid. Keep the pointer down so we can
// inspect the planning layer before the drop reaches the task list.
async function grabTask(page: Page, id: string, part: 'start' | 'end' | 'body') {
  const bar = ganttBar(page, id)
  const grips = bar.locator('.calendar-timeline-grip')
  const target = part === 'body' ? bar : part === 'start' ? grips.first() : grips.last()
  await target.hover()
  const rect = (await target.boundingBox())!
  const unit = (await page.locator('.calendar-timeline-slot').first().boundingBox())!.width
  const x = rect.x + rect.width / 2
  const y = rect.y + rect.height / 2
  await page.mouse.down()
  return { unit, move: (count: number) => page.mouse.move(x + count * unit, y, { steps: 12 }) }
}

for (const id of ['release', 'arrangement', 'band']) {
  test(`Gantt moves ${id} by one hour even when its start is outside the time buffer`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await openCalendar(page, 'gantt', 'Гантт')
    if (id === 'arrangement') await page.getByRole('switch', { name: 'Автопланирование' }).click()
    const row = (task: string) => page.locator(`.calendar-timeline-cell[data-resource-id="${task}"]`)
    const finish = row(id).locator('time')
    const original = (await finish.getAttribute('datetime'))!
    const shifted = new Date(Date.parse(original) + 3600000).toISOString()
    const preview = page.locator(`.mp-gantt [data-preview="${id}"]`)
    const grid = (await page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)').boundingBox())!
    const hour = (await page.locator('.calendar-timeline-slot').first().boundingBox())!.width
    const x = grid.x + grid.width / 2

    // The task without a deadline spans only 11 days. Approach it from a later
    // task so its start stays outside the buffer while its body is in view.
    if (id === 'band') {
      await row('demo').first().click()
      await expect(ganttBar(page, 'demo')).toBeVisible()
      await page.mouse.move(x, grid.y + 20)
      await page.mouse.wheel(-4 * 24 * hour, 0)
    } else await row(id).first().click()
    const bar = ganttBar(page, id)
    await expect(bar).toBeVisible()
    const rect = (await bar.boundingBox())!
    expect(rect.x).toBeLessThan(grid.x)
    const y = rect.y + rect.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + hour, y, { steps: 8 })
    await expect(preview).toBeVisible()
    await expect(finish).toHaveAttribute('datetime', shifted)
    await page.mouse.move(x, y)
    await expect(finish).toHaveAttribute('datetime', original)
    await page.mouse.move(x + hour, y)
    await page.mouse.up()
    await expect(preview).toHaveCount(0)
    await expect(finish).toHaveAttribute('datetime', shifted)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
}

for (const edge of ['start', 'end'] as const) {
  test(`Gantt turns a zero-duration resize from the ${edge} into a milestone at the fixed edge`, async ({ page }) => {
    await openCalendar(page, 'gantt', 'Гантт')
    const bar = ganttBar(page, 'vocal')
    const point = page.locator('[data-milestone=vocal]')
    const deadline = page.locator('[data-deadline=vocal]')
    await expect(deadline).toBeVisible()
    const before = (await bar.boundingBox())!
    const fixed = edge === 'start' ? before.x + before.width : before.x
    const direction = edge === 'start' ? 1 : -1
    const { move } = await grabTask(page, 'vocal', edge)
    await move(direction * 2)
    await expect(point).toBeVisible()
    await expect(deadline).toBeHidden()
    await expect(bar).toBeHidden()
    const preview = (await point.boundingBox())!
    expect(preview.x + preview.width / 2).toBeCloseTo(fixed, 0)
    await move(direction)
    await expect(point).toHaveCount(0)
    const remaining = page.locator('.mp-gantt [data-preview=vocal]')
    await expect(remaining).toBeVisible()
    await expect(deadline).toBeVisible()
    expect((await remaining.boundingBox())!.width).toBeCloseTo(before.width / 2, 0)
    await move(direction * 2)
    await expect(point).toBeVisible()
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect(point).toHaveCount(0)
    await expect(bar).toBeVisible()
    expect(await bar.boundingBox()).toEqual(before)
    await expect(deadline).toBeVisible()

    const again = await grabTask(page, 'vocal', edge)
    await again.move(direction * 2)
    await page.mouse.up()
    await expect(bar).toHaveCount(0)
    await expect(point).toBeVisible()
    expect(await point.boundingBox()).toEqual(preview)
    await expect(deadline).toBeHidden()
    await expect(page.locator('[data-from=vocal][data-to=takesReady]')).toHaveCount(1)
    await point.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Запись вокала')
    await expect(dialog).toContainText('Веха')
    await expect(dialog).not.toContainText('Дедлайн')
    await expect(dialog).toContainText(edge === 'start' ? '12:00' : '10:00')
  })
}

test('Gantt manual mode lets a task overlap its successor without moving it or dropping the link', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  await expect(page.getByRole('switch', { name: 'Автопланирование' })).not.toBeChecked()
  const drums = ganttBar(page, 'drums')
  const guitars = ganttBar(page, 'guitars')
  const milestone = page.locator('[data-milestone=takesReady]')
  const link = page.locator('[data-from=drums][data-to=guitars]')
  const fixedBar = await guitars.boundingBox()
  const fixedPoint = await milestone.boundingBox()
  const original = (await drums.boundingBox())!
  const { unit: hour, move } = await grabTask(page, 'drums', 'body')
  await move(3)
  await expect(page.locator('.mp-gantt [data-preview=guitars]')).toHaveCount(0)
  await page.mouse.up()
  await expect(drums).toHaveCount(1)
  await expect.poll(async () => (await drums.boundingBox())!.x).toBeCloseTo(original.x + 3 * hour, 0)
  expect(await guitars.boundingBox()).toEqual(fixedBar)
  expect(await milestone.boundingBox()).toEqual(fixedPoint)
  await expect(link).toHaveCount(1)
  await drums.click()
  await expect(page.getByRole('dialog')).toContainText('11:30–13:30')
})

for (const part of ['body', 'end'] as const) {
  test(`Gantt auto-planning previews and commits the entire chain while dragging a task's ${part}`, async ({ page }) => {
    await openCalendar(page, 'gantt', 'Гантт')
    const auto = page.getByRole('switch', { name: 'Автопланирование' })
    await expect(auto).not.toBeChecked()
    await auto.click()
    await expect(auto).toBeChecked()
    const drums = ganttBar(page, 'drums')
    const guitars = ganttBar(page, 'guitars')
    const preview = page.locator('.mp-gantt [data-preview=guitars]')
    const point = page.locator('[data-milestone=takesReady]')
    const original = (await drums.boundingBox())!
    const next = (await guitars.boundingBox())!
    const when = (await point.boundingBox())!
    const { move, unit: hour } = await grabTask(page, 'drums', part)
    // The first hour consumes slack. The guitars shift by two hours,
    // consuming the remaining hour before the milestone.
    await move(3)
    await expect(preview).toBeVisible()
    await expect(preview.locator('.calendar-timeline-grip')).toHaveCount(2)
    await expect(guitars).toBeHidden()
    await expect.poll(async () => (await preview.boundingBox())!.x).toBeCloseTo(next.x + 2 * hour, 0)
    expect((await preview.boundingBox())!.width).toBeCloseTo(next.width, 0)
    await expect.poll(async () => (await point.boundingBox())!.x).toBeCloseTo(when.x + hour, 0)

    await move(0)
    await expect(preview).toHaveCount(0)
    await expect(guitars).toBeVisible()
    expect(await guitars.boundingBox()).toEqual(next)
    expect(await point.boundingBox()).toEqual(when)

    await move(3)
    await expect(preview).toBeVisible()
    await page.mouse.up()
    await expect(preview).toHaveCount(0)
    await expect(drums).toHaveCount(1)
    await expect(guitars).toBeVisible()
    await expect.poll(async () => (await guitars.boundingBox())!.x).toBeCloseTo(next.x + 2 * hour, 0)
    expect((await point.boundingBox())!.x).toBeCloseTo(when.x + hour, 0)
    const changed = (await drums.boundingBox())!
    expect(changed.x).toBeCloseTo(original.x + (part === 'body' ? 3 * hour : 0), 0)
    expect(changed.width).toBeCloseTo(original.width + (part === 'end' ? 3 * hour : 0), 0)
    await expect(page.locator('.calendar-timeline-cell[data-resource-id=guitars] time')).toContainText('15:30')
    await point.click()
    await expect(page.getByRole('dialog')).toContainText('15:30')
  })
}

test('Gantt holds the dragged end against the deadline before and after releasing outside', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const bar = ganttBar(page, 'vocal')
  const left = (await bar.boundingBox())!.x
  const reserve = page.locator('[data-deadline=vocal]')
  const right = async (target: typeof bar) => target.evaluate(el => el.getBoundingClientRect().right)
  const limit = await right(reserve)
  const { move } = await grabTask(page, 'vocal', 'end')
  await move(4)
  const mirror = page.locator('[data-preview=vocal]')
  await expect(mirror).toBeVisible()
  expect(await right(mirror)).toBeCloseTo(limit, 1)
  await move(2)
  expect(await right(mirror)).toBeCloseTo(limit, 1)
  await page.mouse.up()
  await expect(mirror).toHaveCount(0)
  expect((await bar.boundingBox())!.x).toBeCloseTo(left, 1)
  expect(await right(bar)).toBeCloseTo(limit, 1)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('auto-planning stops a milestone at the latest predecessor finish, independent of its deadline', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const auto = page.getByRole('switch', { name: 'Автопланирование' })
  await auto.click()
  // Move the vocal deadline to 16:00. Its finish stays 12:00, guitars finish at 13:30.
  const due = page.locator('[data-deadline=vocal] button')
  for (let i = 0; i < 5; i++) await due.press('ArrowRight')
  await expect(due).toHaveAccessibleName(/16:00/)
  const hour = (await page.locator('.calendar-timeline-slot').first().boundingBox())!.width
  const finish = page.locator('.calendar-timeline-cell[data-resource-id=takesReady] time')
  async function shift(hours: number, expected: string) {
    const point = page.locator('[data-milestone=takesReady]')
    await point.hover()
    const { x, y, width, height } = (await point.boundingBox())!
    await page.mouse.down()
    await page.mouse.move(x + width / 2 + hours * hour, y + height / 2, { steps: 10 })
    await expect(finish).toContainText(expected)
    await page.mouse.up()
    await expect(finish).toContainText(expected)
  }
  await shift(-2, '13:30')
  await auto.click()
  await shift(-1, '12:30')
  await auto.click()
  await expect(finish).toContainText('13:30')
})

test('Gantt expands a parent only to the scheduled interval when dragging the left grip past a predecessor', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  await page.getByRole('switch', { name: 'Автопланирование' }).click()
  const original = (await ganttBar(page, 'recording').boundingBox())!
  const { unit: hour, move } = await grabTask(page, 'guitars', 'start')
  const bounds = async (id: string, preview: boolean) => {
    const target = preview ? page.locator(`[data-preview=${id}]`) : ganttBar(page, id)
    await expect(target).toBeVisible()
    return (await target.boundingBox())!
  }
  async function check(finish: number, preview = true) {
    const parent = await bounds('recording', preview)
    const child = await bounds('guitars', preview)
    expect(parent.x).toBeCloseTo(original.x, 0)
    expect(child.x).toBeCloseTo(original.x + 2.5 * hour, 0)
    expect(child.width).toBeCloseTo((finish - 10.5) * hour, 0)
    expect(parent.width).toBeCloseTo((finish - 8) * hour, 0)
  }
  // Drums finish at 10:30. The recording stage starts at 08:00 and is due at 17:00.
  await move(-4)
  await check(16.5)
  await move(-7)
  await check(17)
  await move(-3)
  await check(15.5)
  await move(-6)
  await page.mouse.up()
  await check(17, false)
})

test('Gantt uses the intermediate marks for deadlines in the linked week view', async ({ page }) => {
  const { canvases } = await openPlanning(page)
  await selectPeriod(page, 'Неделя')
  const grids = await canvases.evaluateAll(panes => panes.map(pane =>
    getComputedStyle(pane.querySelector('.calendar-timeline-slot')!).backgroundImage))
  expect(grids).toHaveLength(2)
  expect(grids[0]).toContain('16.6667%')
  expect(grids[0]).toBe(grids[1])
  const handle = page.locator('[data-deadline=vocal] button')
  const before = (await handle.boundingBox())!.x
  await handle.press('ArrowRight')
  await expect(handle).toHaveAccessibleName(/17:30/)
  const day = (await canvases.first().locator('.calendar-timeline-slot').first().boundingBox())!.width
  expect((await handle.boundingBox())!.x - before).toBeCloseTo(day / 6, 0)
  await handle.press('ArrowLeft')
  await expect(handle).toHaveAccessibleName(/13:30/)
})

test('Gantt reserves one day when an inherited deadline clips a successor on the weekly grid', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  await selectPeriod(page, 'Месяц')
  await page.getByRole('switch', { name: 'Автопланирование' }).click()
  // Centre the four-week preset two weeks before today so the entire drag is on screen.
  const body = page.locator('.calendar-timeline-body:has(.calendar-timeline-slot)')
  const twoWeeksAgo = await page.evaluate(() => {
    const date = new Date()
    date.setDate(date.getDate() - 14)
    return date.setHours(12, 0, 0, 0)
  })
  await body.hover()
  await page.mouse.wheel(-Math.round((await body.boundingBox())!.width / 2), 0)
  await expect.poll(() => centerErrorInPixels(page, twoWeeksAgo)).toBeLessThan(1.1)
  // Keep the band as the last dependent task in the preparation stage.
  await page.locator('[data-from=band][data-to=demo]').press('Delete')
  await expect(page.locator('[data-from=band][data-to=demo]')).toHaveCount(0)
  const deadline = page.locator('[data-deadline=arrangement] button')
  // The preparation deadline is today. Move the arrangement deadline
  // forward 18 daily ticks so its successor can reach the same boundary.
  const handle = (await deadline.boundingBox())!
  const slot = (await page.locator('.calendar-timeline-slot').first().boundingBox())!.width
  const x = handle.x + handle.width / 2
  const y = handle.y + handle.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + slot * 18 / 7, y, { steps: 4 })
  await page.mouse.up()
  const band = ganttBar(page, 'band')
  const { unit: week, move } = await grabTask(page, 'arrangement', 'end')
  // Extending by 24 days would leave no room. Stop on the last feasible day.
  await move(24 / 7)
  const preview = page.locator('[data-preview=band]')
  await expect(preview).toBeVisible()
  expect((await preview.boundingBox())!.width).toBeCloseTo(week / 7, 0)
  await page.mouse.up()
  await expect(band).toBeVisible()
  expect((await band.boundingBox())!.width).toBeCloseTo(week / 7, 0)
})

for (const [source, next, shift, latest, deadline] of [
  ['review', 'mastering', 3.5, '22:30', '23:00'], // Master's own deadline.
  ['drums', 'guitars', 6.5, '16:30', '17:00'], // Inherited from the recording stage.
] as const) {
  test(`Gantt auto-planning reserves the last snap for ${next} when ${source} reaches its limit`, async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 940 })
    await openCalendar(page, 'gantt', 'Гантт')
    await page.getByRole('switch', { name: 'Автопланирование' }).click()
    const finish = (id: string) => page.locator(`.calendar-timeline-cell[data-resource-id="${id}"] time`)
    const preview = (id: string) => page.locator(`.mp-gantt [data-preview="${id}"]`)
    const point = page.locator(`[data-milestone="${next}"]`)
    const original = (await ganttBar(page, source).boundingBox())!
    const { unit: hour, move } = await grabTask(page, source, 'body')

    async function checkLimit(dragging: boolean) {
      const current = (id: string) => dragging ? preview(id) : ganttBar(page, id)
      await expect(finish(source)).toContainText(latest)
      await expect(finish(next)).toContainText(deadline)
      await expect(point).toHaveCount(0)
      await expect(current(next)).toBeVisible()
      const before = (await current(source).boundingBox())!
      const after = (await current(next).boundingBox())!
      expect(before.x).toBeCloseTo(original.x + (shift - 0.5) * hour, 0)
      expect(before.width).toBeCloseTo(original.width, 0)
      expect(after.x).toBeCloseTo(before.x + before.width, 0)
      expect(after.width).toBeCloseTo(hour / 2, 0)
      await expect(page.getByRole('alert')).toHaveCount(0)
    }

    // Aim first at the deadline, then past it. Neither pointer position
    // should turn the successor into a milestone or revert the preview.
    await move(shift)
    await checkLimit(true)
    await move(shift + 0.5)
    await checkLimit(true)
    await page.mouse.up()
    await expect(preview(next)).toHaveCount(0)
    await checkLimit(false)
  })
}

async function openPlanning(page: Page) {
  await page.setViewportSize({ width: 1376, height: 900 })
  await page.goto('/e2e/components.html?calendar=planning')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Гантт и ресурсы')
  const canvases = page.locator('[data-timeline-canvas=body]')
  await expect(canvases).toHaveCount(2)
  await page.evaluate(() => document.fonts.ready)
  const bar = (task: string) => page.locator(`.calendar-event[data-task-id="${task}"]`)
  const lane = (person: string) => page.locator(`.calendar-timeline-lane[data-resource-id="${person}"]`)
  await expect(bar('guitars')).toBeVisible()
  return { bar, lane, canvases }
}

test('a quick reversal across the hour and day boundary reuses both planning grids', async ({ page }) => {
  const { canvases } = await openPlanning(page)
  // Drive the gesture clock independently of the speed of the test machine.
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 1000)
  const grid = await canvases.first().evaluate(el => el.parentElement!.getBoundingClientRect().toJSON())
  const x = Math.round(grid.x + grid.width / 2)
  const y = Math.round(grid.y - 14)
  const cells = () => canvases.evaluateAll(panes => panes.map(pane =>
    pane.querySelector('.calendar-timeline-slot')!.getBoundingClientRect().width))
  const initial = await cells()
  const originals = await Promise.all([0, 1].map(index =>
    canvases.nth(index).locator('.calendar-timeline-slot').first().elementHandle()))
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (const dy of [-90, -35, -90, 0]) {
    await page.mouse.move(x, y + dy)
    await page.clock.runFor(32)
    const widths = await cells()
    for (const [index, width] of widths.entries()) expect(width).toBeCloseTo(initial[index] * 2 ** (dy / 80), 1)
  }
  await page.mouse.up()
  await page.clock.runFor(150)
  expect(await page.evaluate(nodes => nodes.every(node => node.isConnected), originals)).toBe(true)
})

test('Gantt and resources preview the same snap, reassign to the closest free slot and undo with Escape', async ({ page }) => {
  const { lane, bar } = await openPlanning(page)
  const task = ganttBar(page, 'guitars')
  const assigned = bar('guitars')
  const assignee = page.locator('.calendar-timeline-cell[data-resource-id=guitars]').filter({ hasText: 'Тимур Орлов' })
  const viewer = page.getByRole('dialog')
  await task.scrollIntoViewIfNeeded()
  const original = (await assigned.boundingBox())!
  const occupied = (await bar('vocal').boundingBox())!
  const end = occupied.x + occupied.width
  const proposed = page.locator('[data-preview=guitars]')
  await assigned.hover()
  await page.mouse.down()
  await page.mouse.move(original.x + original.width / 2, occupied.y + occupied.height / 2, { steps: 6 })
  await expect(lane('singer').locator('[data-task-id=guitars]')).toBeVisible()
  await expect(proposed).toBeVisible()
  await expect(assignee).toBeVisible()
  expect((await proposed.boundingBox())!.x).toBeCloseTo(end, 0)
  expect((await assigned.boundingBox())!.x).toBeCloseTo(end, 0)
  await page.mouse.up()
  await expect(proposed).toHaveCount(0)
  await expect(assignee).toBeVisible()
  await expect(lane('guitarist').locator('.calendar-event')).toHaveCount(0)
  expect((await lane('guitarist').boundingBox())!.height).toEqual((await lane('singer').boundingBox())!.height)
  expect((await task.boundingBox())!.x).toBeCloseTo(end, 0)
  await assigned.click()
  await expect(viewer).toContainText('Тимур Орлов')
  await expect(viewer).toContainText('12:00–14:00')
  await page.keyboard.press('Escape')

  const drag = await grabTask(page, 'guitars', 'body')
  await drag.move(2)
  await expect(proposed).toBeVisible()
  await expect.poll(async () => (await assigned.boundingBox())!.x).toBeCloseTo(end + 2 * drag.unit, 0)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(proposed).toHaveCount(0)
  await expect.poll(async () => (await assigned.boundingBox())!.x).toBeCloseTo(end, 0)
  expect((await task.boundingBox())!.x).toBeCloseTo(end, 0)
})

test('Gantt resource lanes keep a short task on its original interval and honour hidden hours and task colours', async ({ page }) => {
  await page.setViewportSize({ width: 1376, height: 900 })
  const { lane, bar } = await openPlanning(page)
  const drums = bar('drums')
  const accent = (id: string) => bar(id).evaluate(el => getComputedStyle(el).getPropertyValue('--event-accent'))
  const board = await accent('recording')
  expect(board).toBeTruthy()
  expect(await accent('drums')).toBe(board)
  expect(await accent('guitars')).not.toBe(board)
  await selectPeriod(page, 'Неделя')
  const start = (await drums.boundingBox())!
  const day = (await page.locator('.calendar-timeline-slot').last().boundingBox())!.width
  expect(start.width).toBeLessThan(day / 4)
  const x = start.x + start.width / 2
  const destination = (await lane('guitarist').boundingBox())!
  // The week preset has six four-hour editing steps per day. Measure
  // drift and recapture against the editing step, not the native slot.
  const snap = day / 6
  const move = async (delta: number, steps: number) => {
    await page.mouse.move(x + snap * delta, destination.y + destination.height / 2)
    await expect.poll(async () => (await drums.boundingBox())!.x).toBeCloseTo(start.x + snap * steps, 0)
  }
  await drums.hover()
  await page.mouse.down()
  // The target shift starts at 10:00. Even the partial 08:30–10:30 overlap fits.
  await move(0.7, 0)
  await expect(lane('guitarist').locator('[data-task-id=drums]')).toBeVisible()
  expect(await accent('drums')).toBe(board)
  // A four-hour step lands at 12:30 inside the guitar session. The first
  // free start is its exact end at 13:30. The following snap is clear.
  await move(1, 1.25)
  await move(2, 2)
  await move(6, 6)
  await move(0.58, 0)
  await move(0.7, 0)
  await page.mouse.up()
  await expect(lane('guitarist').locator('[data-task-id=drums]')).toBeVisible()
  expect(await accent('drums')).toBe(board)
  expect((await ganttBar(page, 'drums').boundingBox())!.x).toBeCloseTo(start.x, 0)
  await drums.click()
  await expect(page.getByRole('dialog')).toContainText('08:30–10:30')
  await page.keyboard.press('Escape')

  // The editor only starts at 14:00. The hourly hatching is now hidden.
  const evening = (await lane('editor').boundingBox())!
  await drums.hover()
  await page.mouse.down()
  await page.mouse.move(x, evening.y + evening.height / 2, { steps: 6 })
  await page.mouse.up()
  await expect(page.getByRole('alert')).toContainText('рабочих смен')
  await expect(lane('guitarist').locator('[data-task-id=drums]')).toBeVisible()
  expect((await drums.boundingBox())!.x).toBeCloseTo(start.x, 0)
})

test('Gantt resource lanes show locked bookings from other lists and snap to their end', async ({ page }) => {
  const { lane, bar } = await openPlanning(page)
  const fixed = lane('producer').locator('[data-reserved]')
  await expect(fixed).toHaveAttribute('aria-disabled', 'true')
  await expect(fixed.locator('.calendar-timeline-grip')).toHaveCount(0)
  const original = (await fixed.boundingBox())!
  const vocal = (await bar('vocal').boundingBox())!
  await fixed.hover()
  await page.mouse.down()
  await page.mouse.move(original.x + original.width + 80, vocal.y + vocal.height / 2, { steps: 6 })
  await page.mouse.up()
  // A locator click waits for aria-disabled to clear. Send an actual pointer
  // click so the test also covers FullCalendar's delegated click handler.
  await page.mouse.click(original.x + original.width / 2, original.y + original.height / 2)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await fixed.boundingBox()).toEqual(original)

  // Both slots are taken at 10:00. The second becomes free exactly at 11:00.
  const available = original.x + original.width
  await bar('vocal').hover()
  await page.mouse.down()
  await page.mouse.move(vocal.x + vocal.width / 2, original.y + original.height / 2, { steps: 8 })
  await expect(lane('producer').locator('[data-task-id=vocal]')).toBeVisible()
  const preview = page.locator('[data-preview=vocal]')
  await expect(preview).toBeVisible()
  expect((await preview.boundingBox())!.x).toBeCloseTo(available, 0)
  expect((await bar('vocal').boundingBox())!.x).toBeCloseTo(available, 0)
  await page.mouse.up()
  await expect(preview).toHaveCount(0)
  expect((await ganttBar(page, 'vocal').boundingBox())!.x).toBeCloseTo(available, 0)
  expect(await fixed.boundingBox()).toEqual(original)
})

test('Gantt resource lanes hatch closed hours and only whole days off when zoomed out', async ({ page }) => {
  const { lane, bar } = await openPlanning(page)
  const producer = lane('producer')
  const hatching = producer.locator('.calendar-off-hours')
  const checkMorning = async () => {
    // The double lane opens every day at 08:00, exactly when recording starts.
    const start = (await bar('recording').boundingBox())!.x
    const row = (await producer.boundingBox())!
    await expect.poll(() => hatching.evaluateAll((elements, { start, row }) => elements.some(element => {
      const area = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return Math.abs(area.right - start) < 1 && Math.abs(area.top - row.y) < 1 && area.height >= row.height - 1
        && style.backgroundImage.includes('repeating-linear-gradient') && style.pointerEvents === 'none'
    }), { start, row })).toBe(true)
  }
  await checkMorning()
  await selectPeriod(page, 'Неделя')
  await expect(hatching).toHaveCount(0)
  const weekends = lane('drummer').locator('.calendar-off-hours')
  const day = page.locator('.calendar-timeline-slot').last()
  await expect.poll(async () => {
    const width = (await day.boundingBox())!.width
    return weekends.evaluateAll((elements, width) => elements.some(el =>
      Math.abs(el.getBoundingClientRect().width - width * 2) < 1), width)
  }).toBe(true)
  for (const range of ['Месяц', 'Год', '5 лет']) {
    await selectPeriod(page, range)
    await expect(page.locator('.calendar-off-hours')).toHaveCount(0)
  }
  await selectPeriod(page, 'День')
  await checkMorning()
})

test('Gantt resource lanes reserve their concurrency limit through drops, zoom and milestone conversion', async ({ page }) => {
  const { lane, bar } = await openPlanning(page)
  const height = async () => (await lane('producer').boundingBox())!.height
  const initial = await height()
  await expect(lane('producer')).toHaveCSS('background-image', 'none')
  const single = (await lane('drummer').boundingBox())!
  const offset = async (id: string) => (await bar(id).boundingBox())!.y - (await lane('producer').boundingBox())!.y
  const pitch = (await bar('mastering').boundingBox())!.y - (await bar('postproduction').boundingBox())!.y
  expect(pitch).toBeGreaterThan(0)
  expect(initial).toBeCloseTo(single.height + pitch, 0)
  expect((await lane('editor').boundingBox())!.height).toEqual(initial)
  await expect(page.getByRole('columnheader', { name: 'WIP' })).toHaveCount(0)
  await expect(bar('takesReady')).toHaveCount(0)
  const original = (await bar('guitars').boundingBox())!
  const dest = (await lane('producer').boundingBox())!
  await bar('guitars').hover()
  await expect(bar('guitars')).toHaveCSS('cursor', 'default')
  await page.mouse.down()
  await page.mouse.move(original.x + original.width / 2, dest.y + dest.height / 2, { steps: 5 })
  await expect(lane('producer').locator('[data-task-id=guitars]')).toBeVisible()
  await expect(page.locator('[data-dragging=move]')).toHaveCSS('cursor', 'default')
  await expect.poll(async () => (await bar('guitars').boundingBox())!.y - (await bar('recording').boundingBox())!.y)
    .toBeCloseTo(pitch, 0)
  expect(await height()).toEqual(initial)
  expect((await lane('drummer').boundingBox())!.y).toEqual(single.y)
  await page.mouse.up()
  await expect(lane('producer').locator('[data-task-id=guitars]')).toBeVisible()
  const edge = bar('guitars').locator('.calendar-timeline-grip').last()
  await edge.hover()
  await page.mouse.down()
  const edgeBox = (await edge.boundingBox())!
  await page.mouse.move(original.x - 6, edgeBox.y + edgeBox.height / 2, { steps: 6 })
  await expect(bar('guitars')).toHaveCount(0)
  await expect.poll(() => offset('recording')).toBeCloseTo((single.height - 1 - (await bar('drums').boundingBox())!.height) / 2, 0)
  await expect.poll(height).toEqual(initial)
  await page.mouse.up()
  await expect(page.locator('[data-milestone=guitars]')).toHaveCount(1)
  await expect(bar('guitars')).toHaveCount(0)
  await selectPeriod(page, 'Месяц')
  await expect.poll(height).toEqual(initial)
  expect((await lane('drummer').boundingBox())!.y).toEqual(single.y)
})

const rowHeader = (page: Page, id: string) => page.locator(`.calendar-timeline-cell[role=rowheader][data-resource-id="${id}"]`)
const resourceLane = (page: Page, id: string) => page.locator(`.calendar-timeline-lane[data-resource-id="${id}"]`)

async function moveHeader(page: Page, from: string, to: string, fraction: number, column = 0) {
  const cell = page.locator(`.calendar-timeline-cell[data-resource-id="${from}"]`).nth(column)
  const source = (await cell.boundingBox())!
  const target = (await rowHeader(page, to).boundingBox())!
  const x = source.x + Math.min(source.width / 2, 95)
  await page.mouse.move(x, source.y + source.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, target.y + target.height * fraction, { steps: 8 })
  await expect(rowHeader(page, from).locator('[data-drop-slot]')).toHaveCount(1)
}

for (const [view, title, source, target] of [
  ['timeline', 'Таймлайн ресурсов', 'studioB', 'hall'],
  ['gantt', 'Гантт', 'guitars', 'vocal'],
] as const) {
  test(view + ' reorders at one third of the current row on a slow approach and reversal', async ({ page }) => {
    await openCalendar(page, view, title)
    const first = rowHeader(page, source)
    const second = rowHeader(page, target)
    const start = (await first.boundingBox())!
    const original = (await second.boundingBox())!
    const x = start.x + 95
    const above = () => first.evaluate(el => el.getBoundingClientRect().top)
    const down = original.y + original.height / 3
    await moveHeader(page, source, target, .22)
    expect(await above()).toBe(start.y)
    await page.mouse.move(x, down + 3, { steps: 3 })
    await expect.poll(above).toBeGreaterThan(start.y)
    const displaced = (await second.boundingBox())!
    const up = displaced.y + displaced.height * 2 / 3
    await page.mouse.move(x, up + 3, { steps: 4 })
    expect(await above()).toBeGreaterThan(start.y)
    await page.mouse.move(x, up - 3)
    await expect.poll(above).toBe(start.y)
    await page.mouse.up()
    await expect(first.locator('[data-drop-slot]')).toHaveCount(0)
    expect(await above()).toBe(start.y)
  })
}

test('releasing over the one-pixel resource divider keeps the proposed order', async ({ page }) => {
  await openCalendar(page, 'timeline', 'Таймлайн ресурсов')
  const a = rowHeader(page, 'studioA')
  const b = rowHeader(page, 'studioB')
  const after = async () => (await a.boundingBox())!.y > (await b.boundingBox())!.y
  await moveHeader(page, 'studioA', 'studioB', .7)
  await expect.poll(after).toBe(true)
  const slot = (await a.boundingBox())!
  await page.mouse.move(slot.x + 95, slot.y + slot.height)
  await page.mouse.up()
  await expect(a.locator('[data-drop-slot]')).toHaveCount(0)
  expect(await after()).toBe(true)
})

test('timeline rows follow their resources without nesting or reassigning bookings', async ({ page }) => {
  await openCalendar(page, 'timeline', 'Таймлайн ресурсов')
  const studioA = rowHeader(page, 'studioA')
  const top = () => studioA.evaluate(el => el.getBoundingClientRect().top)
  const original = await top()
  await expect(studioA).toHaveCSS('cursor', 'default')
  await moveHeader(page, 'studioA', 'studioB', .85)
  await expect(page.locator('body')).toHaveCSS('cursor', 'default')
  await expect.poll(top).toBeGreaterThan(original)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(top).toBe(original)
  await moveHeader(page, 'studioA', 'studioB', .85)
  await page.mouse.up()
  await selectPeriod(page, 'Неделя')
  await expect.poll(top).toBeGreaterThan(original)
  await expect(resourceLane(page, 'studioA')).toContainText('Запись вокала')
  await expect(page.locator('.calendar-stage-expander')).toHaveCount(0)

  const { lane } = await openPlanning(page)
  const before = (await rowHeader(page, 'guitarist').boundingBox())!
  await moveHeader(page, 'guitarist', 'singer', .85)
  await page.mouse.up()
  await button(page, 'Ресурсы').click()
  await button(page, 'Ресурсы').click()
  await expect.poll(() => rowHeader(page, 'guitarist').evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThan(before.y)
  await expect(lane('guitarist').locator('[data-task-id=guitars]')).toBeVisible()
})

test('resource categories fold, filter and restore independently of sorting and capacity', async ({ page }) => {
  await page.setViewportSize({ width: 1376, height: 1100 })
  await openCalendar(page, 'timeline', 'Таймлайн ресурсов')
  const groups = page.locator('.calendar-category')
  const labels = ['Помещения', 'Люди', 'Оборудование']
  await expect(groups).toHaveText(labels)
  const order = () => page.locator('.calendar-timeline-cell').evaluateAll(rows => rows.map(row => row.getAttribute('data-resource-id')))
  const initial = await order()
  await moveHeader(page, 'studioA', 'drummer', .7)
  await page.mouse.up()
  await expect(page.locator('[data-drop-slot]')).toHaveCount(0)
  await expect.poll(order).toEqual(initial)
  await moveHeader(page, 'microphone', 'recorder', .85)
  await page.mouse.up()
  await expect(page.locator('[data-drop-slot]')).toHaveCount(0)
  await expect.poll(async () => (await order()).slice(-2)).toEqual(['recorder', 'microphone'])

  await button(page, 'Помещения').click()
  await expect(resourceLane(page, 'studioA')).toHaveCount(0)
  await expect(resourceLane(page, 'producer')).toBeVisible()
  await button(page, 'Категории').click()
  await page.getByRole('checkbox', { name: 'Люди' }).click()
  await expect(groups).toHaveText(['Помещения', 'Оборудование'])
  await page.getByRole('checkbox', { name: 'Помещения' }).click()
  await expect(groups).toHaveText(['Оборудование'])
  await button(page, 'Показать все').click()
  await button(page, 'Скрыть все').click()
  await expect(groups).toHaveCount(0)
  await expect(page.locator('.calendar-event')).toHaveCount(0)
  await expect(page.getByText('Все категории скрыты')).toBeVisible()
  await page.keyboard.press('Escape')
  await button(page, 'Категории').click()
  await button(page, 'Показать все').click()
  await page.keyboard.press('Escape')
  await expect(groups).toHaveText(labels)
  await expect(resourceLane(page, 'studioA')).toHaveCount(0)
  await button(page, 'Помещения').click()
  await expect.poll(async () => (await order()).slice(-2)).toEqual(['recorder', 'microphone'])
  await expect(resourceLane(page, 'studioA')).toContainText('Запись дуэта')
})

test('dragging a shared booking keeps its other resources and never crosses categories', async ({ page }) => {
  await page.setViewportSize({ width: 1376, height: 1100 })
  await openCalendar(page, 'timeline', 'Таймлайн ресурсов')
  const duet = (id: string) => resourceLane(page, id).locator('.calendar-event').filter({ hasText: 'Запись дуэта' })
  const bounds = async (id: string) => (await duet(id).boundingBox())!
  const original = await bounds('studioA')
  const drag = async (from: string, to: string, dx = 0) => {
    const source = await bounds(from)
    const target = (await resourceLane(page, to).boundingBox())!
    await duet(from).hover()
    await page.mouse.down()
    await page.mouse.move(source.x + source.width / 2 + dx, target.y + target.height / 2, { steps: 10 })
  }
  await drag('studioA', 'producer', -original.width)
  await page.mouse.up()
  for (const id of ['studioA', 'producer', 'microphone']) {
    await expect(duet(id)).toHaveCount(1)
    expect((await bounds(id)).x).toBeCloseTo(original.x, 0)
  }

  // The recorder is busy at 18:00. All three lanes must snap back together to 15:30–18:00.
  await drag('microphone', 'recorder')
  await expect(duet('recorder')).toBeVisible()
  await expect(duet('microphone')).toHaveCount(0)
  const earlier = original.x - original.width / 5
  for (const id of ['studioA', 'producer', 'recorder']) {
    await expect.poll(async () => (await bounds(id)).x).toBeCloseTo(earlier, 0)
  }
  await page.mouse.up()
  await duet('producer').click()
  const details = page.getByRole('dialog')
  await expect(details).toContainText('Студия А')
  await expect(details).toContainText('Портативный рекордер')
  await expect(details).toContainText('15:30–18:00')
  await page.keyboard.press('Escape')

  await button(page, 'Категории').click()
  await page.getByRole('checkbox', { name: 'Оборудование' }).click()
  await page.keyboard.press('Escape')
  await drag('studioA', 'studioA', original.width / 5)
  await page.mouse.up()
  await expect.poll(async () => (await bounds('studioA')).x).toBeCloseTo(earlier, 0)
  await drag('studioA', 'studioA', -original.width / 5)
  await page.mouse.up()
  await button(page, 'Категории').click()
  await button(page, 'Показать все').click()
  await page.keyboard.press('Escape')
  await expect(duet('recorder')).toBeVisible()
  for (const id of ['studioA', 'producer', 'recorder']) {
    expect((await bounds(id)).x).toBeCloseTo(earlier - original.width / 5, 0)
  }
})

test('the paired timeline keeps assignment, room and equipment on the same Gantt interval', async ({ page }) => {
  await openPlanning(page)
  await page.setViewportSize({ width: 1376, height: 1300 })
  const task = ganttBar(page, 'review')
  const booking = (resource: string) => resourceLane(page, resource).locator('[data-task-id=review]')
  await button(page, 'Люди').click()
  const original = (await booking('studioA').boundingBox())!
  const target = (await resourceLane(page, 'studioB').boundingBox())!
  await booking('studioA').hover()
  await page.mouse.down()
  await page.mouse.move(original.x - original.width / 2, target.y + target.height / 2, { steps: 8 })
  await expect(booking('studioB')).toBeVisible()
  await expect(booking('studioA')).toHaveCount(0)
  await page.mouse.up()
  await button(page, 'Люди').click()
  const x = (await task.boundingBox())!.x
  expect(x).toBeCloseTo(original.x - original.width, 0)
  const resources = page.getByRole('region', { name: 'Ресурсы', exact: true })
  for (const id of ['producer', 'studioB', 'recorder']) {
    // The equipment lanes can be outside Scheduler's mounted row window.
    if (id === 'recorder') await resources.locator('[data-timeline-canvas=body]').evaluate(el => {
      const body = el.parentElement!
      body.scrollTop = body.scrollHeight
    })
    await expect(booking(id)).toBeVisible()
    await expect.poll(async () => (await booking(id).boundingBox())!.x).toBeCloseTo(x, 0)
  }
  await button(page, 'Категории').click()
  await button(page, 'Скрыть все').click()
  await page.keyboard.press('Escape')
  await expect(task).toBeVisible()
  await button(page, 'Ресурсы').click()
  await button(page, 'Ресурсы').click()
  await expect(page.getByText('Все категории скрыты')).toBeVisible()
  await button(page, 'Категории').click()
  await button(page, 'Показать все').click()
  await page.keyboard.press('Escape')
  await expect(booking('studioB')).toBeVisible()
})

test('Gantt waits for a new dwell on the displaced task and ignores the empty slot', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const source = rowHeader(page, 'guitars')
  const target = rowHeader(page, 'vocal')
  const start = (await source.boundingBox())!
  const original = (await target.boundingBox())!
  const marker = target.locator('[data-drop-placement=inside]')
  const x = start.x + 95
  await moveHeader(page, 'guitars', 'vocal', .15)
  // Cross in one move, then leave the pointer still over the gap.
  const heldY = original.y + original.height * .6
  await page.mouse.move(x, heldY)
  await expect.poll(async () => (await target.boundingBox())!.y).toBeCloseTo(start.y, 0)
  const gap = (await source.boundingBox())!
  expect(heldY).toBeGreaterThan(gap.y)
  expect(heldY).toBeLessThan(gap.y + gap.height)
  await page.waitForTimeout(600)
  await expect(marker).toHaveCount(0)

  const moved = (await target.boundingBox())!
  await page.mouse.move(x, moved.y + moved.height * .9)
  await page.waitForTimeout(250)
  await expect(marker).toHaveCount(0)
  await expect(marker).toHaveCount(1)
  await page.mouse.up()
  await target.locator('.calendar-stage-expander').click()
  await expect(source).toHaveCount(0)
})

test('Gantt sorts siblings, nests on dwell and detaches to the root from any frozen column', async ({ page }) => {
  const { lane } = await openPlanning(page)
  const header = (id: string) => rowHeader(page, id)
  const titleX = (id: string) => header(id).locator('button').evaluate(el => el.getBoundingClientRect().x)
  const root = await titleX('recording')
  const child = await titleX('guitars')
  await moveHeader(page, 'guitars', 'vocal', .85, 1)
  await page.mouse.up()
  await expect.poll(async () => (await header('guitars').boundingBox())!.y - (await header('vocal').boundingBox())!.y).toBeGreaterThan(0)
  expect(await titleX('guitars')).toBe(child)
  await moveHeader(page, 'guitars', 'vocal', .95)
  await expect(header('vocal').locator('[data-drop-placement=inside]')).toHaveCount(1)
  await page.mouse.up()
  await expect.poll(() => titleX('guitars')).toBeGreaterThan(child)
  await header('vocal').locator('.calendar-stage-expander').click()
  await expect(header('guitars')).toHaveCount(0)
  await expect(lane('guitarist').locator('[data-task-id=guitars]')).toBeVisible()
  await header('vocal').locator('.calendar-stage-expander').click()
  await moveHeader(page, 'guitars', 'postproduction', .08, 2)
  await page.mouse.up()
  await expect.poll(() => titleX('guitars')).toBe(root)
  await header('recording').locator('.calendar-stage-expander').click()
  await expect(header('guitars')).toBeVisible()
  await expect(header('vocal')).toHaveCount(0)
})

test('Gantt covers both panes on the first frame of a jump between opposite ends', async ({ page }) => {
  const { canvases } = await openPlanning(page)
  const body = canvases.first().locator('..')
  const headers = page.locator('.calendar-timeline-body:has(.calendar-timeline-cell)').first()
  // The tall pane fits most of this project. The short pane must recycle rows.
  for (const height of [1300, 660]) {
    await page.setViewportSize({ width: 1676, height })
    await expect.poll(() => body.evaluate(el => el.clientHeight > 350)).toBe(height === 1300)
    await body.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(headers.locator('[role=rowheader][data-resource-id=promotion]')).toBeInViewport()
    if (height === 660) await expect(headers.locator('[role=rowheader][data-resource-id=preparation]')).toHaveCount(0)
    for (const top of [true, false]) {
      // Capture the first paint opportunity after a single scroll, before any delayed
      // virtualizer can repair a blank frame. Polling here would miss the regression.
      const gaps = await body.evaluate((pane, top) => new Promise<number[]>(resolve => {
        const grid = document.querySelector<HTMLElement>('.calendar-timeline-body:has(.calendar-timeline-cell)')!
        const gap = (host: Element, selector: string) => {
          const rows = host.querySelectorAll(selector)
          const edge = rows[top ? 0 : rows.length - 1]?.getBoundingClientRect()
          const box = host.getBoundingClientRect()
          if (!edge) return box.height
          return top ? edge.top - box.top : box.bottom - edge.bottom
        }
        pane.addEventListener('scroll', () => requestAnimationFrame(() => resolve([
          gap(grid, '[role=rowheader][data-resource-id]'), gap(pane, '.calendar-timeline-lane'),
        ])), { once: true })
        // Move beyond the current time buffer, then jump vertically in one step.
        pane.scrollLeft += pane.clientWidth * (top ? 3 : -5)
        pane.scrollTop = top ? 0 : pane.scrollHeight
      }), top)
      expect(Math.max(...gaps), 'uncovered pixels at the ' + (top ? 'top' : 'bottom')).toBeLessThanOrEqual(1)
      const id = top ? 'preparation' : 'promotion'
      await expect(headers.locator('[role=rowheader][data-resource-id=' + id + ']')).toBeInViewport()
    }
  }
})

test('Gantt presents a filled frame after vertical and cold horizontal jumps under load', async ({ page }, info) => {
  await page.setViewportSize({ width: 1676, height: 660 })
  await page.goto('/e2e/components.html?calendar=planning&load=400')
  const canvases = page.locator('[data-timeline-canvas=body]')
  await expect(canvases).toHaveCount(2)
  await page.evaluate(() => document.fonts.ready)
  for (const [index, name] of ['Gantt', 'Resources'].entries()) {
    const body = canvases.nth(index).locator('..')
    await expect.poll(() => body.evaluate(el => el.scrollHeight)).toBeGreaterThan(15000)
    // Cross the mounted horizontal range before each of the last four jumps.
    const jumps = [0, 0, 3, 3, -9, 3]
    const times = await measureTimelineJumps(page, body, jumps)
    const results = times.map((timing, i) => ({
      direction: i % 2 ? 'up' : 'down', horizontalScreens: jumps[i], ...timing,
    }))
    await info.attach(name + ' wheel to filled frame', { body: JSON.stringify(results), contentType: 'application/json' })
    // Catch the reported half-second stall independently of the first-frame gap test.
    for (const result of results) expect(result.presentedMs, JSON.stringify(result)).toBeLessThan(500)
  }
})

test('Gantt follows the virtual rows under a stationary pointer during edge scrolling', async ({ page }) => {
  await openPlanning(page)
  const body = page.locator('.calendar-timeline-body:has(.calendar-timeline-cell)').first()
  const viewport = (await body.boundingBox())!
  const item = rowHeader(page, 'guitars')
  const source = (await item.boundingBox())!
  const x = source.x + 105
  const y = viewport.y + viewport.height - 6
  await page.mouse.move(x, source.y + source.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, y, { steps: 12 })
  await expect.poll(() => body.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
  await expect(item.locator('[data-drop-slot]')).toHaveCount(1)
  await expect.poll(async () => {
    const gap = await item.boundingBox()
    return !!gap && gap.y < y && gap.y + gap.height > y
  }).toBe(true)
  await page.mouse.up()
  await expect(item.locator('[data-drop-slot]')).toHaveCount(0)
  expect((await item.boundingBox())!.y).toBeGreaterThan((await rowHeader(page, 'promotion').boundingBox())!.y)
})

test('resource slots fill from the top and snap a conflicting move to the closest free interval', async ({ page }) => {
  await openCalendar(page, 'timeline', 'Таймлайн ресурсов')
  const vocal = page.locator('.calendar-event').filter({ hasText: 'Запись вокала' })
  const hall = resourceLane(page, 'hall')
  const strings = hall.locator('.calendar-event').first()
  const original = (await vocal.boundingBox())!
  const single = (await resourceLane(page, 'studioA').boundingBox())!
  const double = (await hall.boundingBox())!
  const firstSlot = original.y - single.y
  const offset = async (item: Locator) => (await item.boundingBox())!.y - double.y
  expect(await offset(strings)).toBe(firstSlot)
  const move = async (to: string, hours = 0) => {
    const target = (await resourceLane(page, to).boundingBox())!
    await vocal.hover()
    await page.mouse.down()
    await page.mouse.move(original.x + original.width * (.5 + hours / 3), target.y + target.height / 2, { steps: 10 })
    await page.mouse.up()
    await expect(resourceLane(page, to)).toContainText('Запись вокала')
    expect((await hall.boundingBox())!.height).toBe(double.height)
  }
  await move('hall')
  await expect.poll(() => offset(vocal)).toBe(firstSlot + double.height - single.height)
  await move('studioB', 2)
  await expect.poll(() => offset(strings)).toBe(firstSlot)
  // 12:00–15:00 overlaps 13:00–16:00. The earlier gap ends at 13:00.
  await expect.poll(async () => (await vocal.boundingBox())!.x).toBeCloseTo(original.x, 0)
  await vocal.click()
  await expect(page.getByRole('dialog')).toContainText('10:00–13:00')
})

test('planning shows one toolbar and time scale in the first open pane and fits the Gantt to its visible tasks', async ({ page }) => {
  const { canvases, lane } = await openPlanning(page)
  const gantt = button(page, 'Гантт')
  const resources = button(page, 'Ресурсы')
  const today = button(page, 'Сегодня')
  const resourcePane = page.getByRole('region', { name: 'Ресурсы', exact: true })
  const checkHeader = async (heading: Locator) => {
    await expect(today).toHaveCount(1)
    await expect(page.locator('[data-timeline-canvas=header]:visible')).toHaveCount(1)
    const scale = resourcePane.locator('[data-timeline-canvas=header]')
    if (heading === resources) {
      await expect(scale).toBeVisible()
      await expect(scale.locator('.calendar-timeline-label').first()).toBeVisible()
      await expect(resourcePane.getByText('Ресурс', { exact: true })).toBeVisible()
    } else {
      await expect(scale).toBeHidden()
      await expect(scale.locator('.calendar-timeline-label')).toHaveCount(0)
      await expect.poll(() => resourcePane.evaluate(pane => {
        const bottom = pane.querySelector('button')!.getBoundingClientRect().bottom
        const gap = (selector: string) => pane.querySelector(selector)!.getBoundingClientRect().top - bottom
        return Math.max(gap('.calendar-category'), gap('.calendar-category-lane'))
      })).toBeLessThan(3)
    }
    const center = (control: Locator) => control.evaluate(el => el.getBoundingClientRect().y + el.clientHeight / 2)
    await expect.poll(async () => Math.abs(await center(heading) - await center(today))).toBeLessThan(1)
  }

  await page.setViewportSize({ width: 1956, height: 1294 })
  await checkHeader(gantt)
  await resources.click()
  await expect(canvases).toHaveCount(1)
  const top = () => resources.evaluate(el => el.getBoundingClientRect().top)
  const gap = async () => await top() - await lane('promotion').evaluate(el => el.getBoundingClientRect().bottom)
  await expect.poll(gap).toBeCloseTo(10, 0)
  const expanded = await top()
  await page.locator('.calendar-timeline-cell[data-resource-id=recording] .calendar-stage-expander').click()
  await expect.poll(top).toBeLessThan(expanded - 100)
  await expect.poll(gap).toBeCloseTo(10, 0)

  await page.setViewportSize({ width: 1376, height: 640 })
  await expect(resources).toBeInViewport()
  await expect.poll(() => canvases.evaluate(el => el.parentElement!.scrollHeight - el.parentElement!.clientHeight)).toBeGreaterThan(100)
  await gantt.click()
  await expect(today).toHaveCount(0)
  await resources.click()
  await checkHeader(resources)
  await gantt.click()
  await checkHeader(gantt)
})

test('dragging either planning divider shares the column width with every timeline', async ({ page }) => {
  const { bar } = await openPlanning(page)
  const dividers = page.locator('.calendar-timeline-divider')
  const x = (index = 0) => dividers.nth(index).evaluate(el => el.getBoundingClientRect().x)
  const resize = async (index: number, distance: number) => {
    const rect = (await dividers.nth(index).boundingBox())!
    const target = rect.x + distance
    const y = rect.y + rect.height / 2
    await page.mouse.move(rect.x + rect.width / 2, y)
    await page.mouse.down()
    await page.mouse.move(target + rect.width / 2, y, { steps: 6 })
    await expect.poll(() => x()).toBeCloseTo(target, 0)
    await expect.poll(() => x(1)).toBeCloseTo(target, 0)
    await page.mouse.up()
    await expect.poll(async () => {
      const task = (await ganttBar(page, 'recording').boundingBox())!
      const assigned = (await bar('recording').boundingBox())!
      return Math.abs(task.x - assigned.x) + Math.abs(task.width - assigned.width)
    }).toBeLessThan(1)
    return target
  }

  await resize(0, 94)
  const width = await resize(1, -42)
  await selectPeriod(page, 'Неделя')
  await button(page, 'Гантт').click()
  await button(page, 'Гантт').click()
  await expect.poll(() => x()).toBeCloseTo(width, 0)
  await expect.poll(() => x(1)).toBeCloseTo(width, 0)
  await openCalendar(page, 'timeline', 'Таймлайн ресурсов')
  await expect.poll(() => x()).toBeCloseTo(width, 0)
  await openCalendar(page, 'gantt', 'Гантт')
  await expect.poll(() => x()).toBeCloseTo(width, 0)
  await page.reload()
  await expect.poll(() => x()).toBeCloseTo(width, 0)
})

test('Gantt and resources share horizontal scrolling, zoom and presets across collapsed panes', async ({ page }) => {
  const { canvases, bar } = await openPlanning(page)
  const aligned = async () => {
    const top = await ganttBar(page, 'recording').boundingBox()
    const bottom = await bar('recording').boundingBox()
    if (!top || !bottom) return false
    return Math.abs(top.x - bottom.x) < 1 && Math.abs(top.width - bottom.width) < 1
  }
  const position = async () => (await bar('recording').boundingBox())!
  const original = await position()
  await bar('recording').hover()
  await page.mouse.wheel(90, 0)
  await expect.poll(async () => (await position()).x).toBeCloseTo(original.x - 90, 0)
  await expect.poll(aligned).toBe(true)
  await expect.poll(() => page.locator('[data-timeline-canvas]').evaluateAll(nodes =>
    new Set(nodes.map(el => el.parentElement!.scrollLeft)).size)).toBe(1)
  await bar('recording').hover()
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, 170)
  await page.keyboard.up('Control')
  await expect.poll(async () => (await position()).width).toBeLessThan(original.width * 0.8)
  await expect.poll(aligned).toBe(true)
  await button(page, 'Гантт').click()
  await expect(canvases).toHaveCount(1)
  await selectPeriod(page, 'Неделя')
  await button(page, 'Гантт').click()
  await expect(canvases).toHaveCount(2)
  await expect.poll(aligned).toBe(true)
  await button(page, 'Ресурсы').click()
  await expect(canvases).toHaveCount(1)
  await selectPeriod(page, 'День')
  await button(page, 'Ресурсы').click()
  await expect(canvases).toHaveCount(2)
  await expect.poll(aligned).toBe(true)
  await page.getByRole('radio', { name: 'English' }).click()
  await expect(button(page, 'Resources')).toHaveAttribute('aria-expanded', 'true')
  await expect.poll(aligned).toBe(true)
})

test('Gantt and resources propagate automatic scheduling in both directions, including after folding the tree', async ({ page }) => {
  const { bar } = await openPlanning(page)
  const auto = page.getByRole('switch', { name: 'Автопланирование' })
  await auto.click()
  await expect(auto).toBeChecked()
  const guitars = bar('guitars')
  const original = (await guitars.boundingBox())!
  const drums = bar('drums')
  const start = (await drums.boundingBox())!
  const hour = start.width / 2
  await drums.hover()
  await page.mouse.down()
  await page.mouse.move(start.x + start.width / 2 + 3 * hour, start.y + start.height / 2, { steps: 8 })
  const next = original.x + 2 * hour
  const projected = page.locator('[data-preview=guitars]')
  await expect(projected).toBeVisible()
  expect((await projected.boundingBox())!.x).toBeCloseTo(next, 0)
  expect((await guitars.boundingBox())!.x).toBeCloseTo(next, 0)
  await expect(page.locator('.calendar-timeline-cell[data-resource-id=takesReady] time')).toContainText('15:30')
  await page.mouse.up()
  await expect(projected).toHaveCount(0)
  await expect.poll(async () => (await ganttBar(page, 'guitars').boundingBox())!.x).toBeCloseTo(next, 0)

  await button(page, 'Гантт').click()
  await expect(auto).toBeChecked()
  const again = (await drums.boundingBox())!
  await drums.hover()
  await page.mouse.down()
  await page.mouse.move(again.x + again.width / 2 + hour, again.y + again.height / 2, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => (await guitars.boundingBox())!.x).toBeCloseTo(next + hour, 0)
  await button(page, 'Гантт').click()
  await expect.poll(async () => (await ganttBar(page, 'guitars').boundingBox())!.x).toBeCloseTo(next + hour, 0)
  const drag = await grabTask(page, 'drums', 'end')
  await drag.move(0.5)
  await expect.poll(async () => (await guitars.boundingBox())!.x).toBeCloseTo(next + 1.5 * hour, 0)
  await page.mouse.up()
  await expect.poll(async () => (await ganttBar(page, 'guitars').boundingBox())!.x).toBeCloseTo(next + 1.5 * hour, 0)
})
