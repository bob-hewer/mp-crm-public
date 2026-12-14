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
