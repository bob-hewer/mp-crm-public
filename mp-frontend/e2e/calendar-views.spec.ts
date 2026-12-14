import { expect, test, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const studio = (page: Page, name: string) => page.locator('.calendar-resource').filter({ hasText: name })

async function openCalendar(page: Page, kind: string, title: string) {
  await page.goto('/e2e/components.html?calendar=' + kind)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title)
  await expect(button(page, kind === 'standard' ? 'Месяц' : 'День')).toHaveAttribute('aria-pressed', 'true')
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
  await selectPeriod(page, 'День')
  await checkBooking('Студия Б')
})

test('Gantt keeps scheduled work visible at the week, month and year scales', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await openCalendar(page, 'gantt', 'Гантт')
  for (const period of ['Неделя', 'Месяц', 'Год']) {
    await selectPeriod(page, period)
    await expect(page.locator('.calendar-event').first()).toBeVisible()
  }
  await selectPeriod(page, 'День')
  await expect(studio(page, 'Студия А')).toBeVisible()
  expect(errors).toEqual([])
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
  const aligned = async () => {
    await expect.poll(async () => Math.abs((await rect(finish)).x - await right(bar))).toBeLessThan(2)
    const port = await rect(finish)
    const event = await rect(bar)
    expect(Math.abs(port.y + port.height / 2 - event.y - event.height / 2)).toBeLessThan(1.5)
  }
  await expect(line).toBeVisible()
  await aligned()
  const atDeadline = await right(line)
  const before = await rect(bar)
  const slack = (await rect(reserve)).width
  const move = async (hours: number) => {
    const event = await rect(bar)
    const x = event.x + event.width / 2
    const y = event.y + event.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + hours * event.width / 2, y, { steps: 15 })
    await page.mouse.up()
    // FullCalendar retires its drag mirror after the pointerup frame.
    await expect(bar).toHaveCount(1)
  }
  await move(1)
  await expect.poll(async () => (await rect(bar)).x).toBeGreaterThan(before.x + before.width * 0.4)
  await aligned()
  expect(await right(line)).toBeCloseTo(atDeadline, 0)
  expect((await rect(reserve)).width).toBeLessThan(slack / 2)
  await move(2)
  await bar.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('11:00')
  await expect(dialog).toContainText('13:30')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 790, height: 570 })
  await aligned()
  await bar.hover()
  await page.mouse.wheel(190, 0)
  await expect.poll(async () => (await rect(bar)).x).toBeLessThan(before.x)
  await aligned()
})

test('Gantt moves a milestone as a point and edits finish-to-start links with pointer and keyboard', async ({ page }) => {
  await openCalendar(page, 'gantt', 'Гантт')
  const point = page.locator('[data-milestone="takesReady"]')
  const from = page.locator('[data-task="drums"][data-side="finish"]')
  const to = page.locator('[data-task="mixing"][data-side="start"]')
  const link = page.locator('[data-from="drums"][data-to="mixing"]')
  await expect(point).toBeVisible()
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
  await from.dragTo(to, { steps: 12 })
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
  const slot = (await page.locator('[data-deadline="vocal"]').boundingBox())!.width / 3
  const x = before.x + before.width / 2
  const y = before.y + before.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 0.8 * slot, y, { steps: 10 })
  await page.mouse.up()
  await expect.poll(async () => (await point.boundingBox())!.x).toBeCloseTo(before.x - slot, 0)
  await point.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Веха')
  await expect(dialog).toContainText('14:00')
  await page.keyboard.press('Escape')
  await page.getByRole('radio', { name: 'Тёмная тема' }).click()
  await page.getByRole('radio', { name: 'English' }).click()
  await expect(point).toHaveAccessibleName(/Milestone/)
  await expect(link).toHaveCount(1)
  await button(page, 'Week').click()
  await expect(point).toBeVisible()
  await button(page, 'Day').click()
  await expect(link).toHaveCount(1)
  await point.click()
  await expect(dialog).toContainText('14:00')
})
