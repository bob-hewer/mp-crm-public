import { expect, test, type Locator, type Page } from '@playwright/test'
import english from '../resources/i18n/en/shell-search.json' with { type: 'json' }
import records from '../resources/i18n/ru/shell-search.json' with { type: 'json' }

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

test.beforeEach(async ({ page }) => {
  await page.goto('/e2e/components.html?shell')
  await expect(title(page)).toHaveText('Сделки')
  await page.evaluate(() => document.fonts.ready)
})

const rail = (page: Page) => page.locator('[data-shell=rail]')
const menu = (page: Page) => page.locator('[data-shell=menu]')
const title = (page: Page) => page.getByRole('main').getByRole('heading', { level: 1 })
const button = (parent: Locator, name: string) => parent.getByRole('button', { name, exact: true })
const search = (page: Page) => page.locator('input[role=combobox]').filter({ visible: true })

const transparent = 'rgba(0, 0, 0, 0)'
async function expectNeutralPill(indicator: Locator) {
  const palette = await indicator.evaluate(el => {
    const style = getComputedStyle(el)
    return {
      fill: style.getPropertyValue('--color-action-normal-fill'),
      neutral: style.getPropertyValue('--color-control-hover'),
    }
  })
  expect(palette.neutral).toBeTruthy()
  expect(palette.fill).toBe(palette.neutral)
}

async function checkEllipsis(action: Locator) {
  const icon = action.locator('.tabler-icon-dots-vertical')
  await expect(icon).toBeVisible()
  const box = (await action.boundingBox())!
  expect(box.width).toBeLessThan(box.height)
  await expect(action).toHaveCSS('background-color', transparent)
  await expect(icon).toHaveCSS('opacity', '0.6')
  await action.hover()
  await expect(icon).toHaveCSS('opacity', '1')
  await expect(action).toHaveCSS('background-color', transparent)
}

test('the rail hosts notifications and the sidebar ends with the viewer’s account', async ({ page }) => {
  await expect(rail(page)).toHaveCSS('width', '64px')
  await expect(page.locator('[data-shell=logo]')).toHaveCSS('height', '64px')
  await expect(menu(page)).toHaveCSS('width', '260px')
  await expect(menu(page)).not.toHaveCSS('box-shadow', 'none')
  await expect(page.locator('[data-shell=header]')).toHaveCount(0)
  await expect(title(page)).toHaveCSS('clip-path', 'inset(50%)')
  await expect(button(viewTabs(page), 'Поиск')).toBeVisible()
  await expect(button(rail(page), 'Поиск')).toHaveCount(0)
  const bar = (await rail(page).boundingBox())!
  const names = ['CRM', 'Задачи', 'Календарь', 'Уведомления', 'Обновления', 'Чаты', 'Справка', 'Корзина', 'Настройки']
  for (const [index, name] of names.entries()) {
    const action = button(rail(page), name)
    await expect(action).toBeVisible()
    const offset = index < 3 ? index * 64 : bar.height - (names.length - index) * 64
    expect(await action.boundingBox()).toEqual({ x: bar.x, y: bar.y + offset, width: 64, height: 64 })
    await expect(action).toHaveCSS('border-radius', '0px')
  }

  const account = button(menu(page), 'Меню пользователя')
  await expect(account.locator('img')).toHaveCount(0)
  await expect(account.getByText('АЖ', { exact: true })).toBeVisible()
  await expect(account.getByText(records.contact1)).toBeVisible()
  await expect(account).toHaveAccessibleDescription(records.contact1)
  const box = (await account.boundingBox())!
  expect(box.width).toBeGreaterThan(box.height)
  expect(box.width).toBeLessThan(236)
  expect(box.height).toBe(32)
  await expect(account.locator('svg')).toHaveCount(1)
  expect(box.y + box.height).toBeGreaterThan(bar.height - 20)
  await account.click()
  const profile = page.getByRole('dialog', { name: 'Меню пользователя' })
  await expect(profile.getByRole('radio', { name: 'Русский' })).toBeVisible()
  await expect(button(profile, 'Профиль')).toBeVisible()
  await expect(button(profile, 'Выйти')).toBeVisible()
  for (const mode of [0, 1, 0]) {
    const theme = profile.getByRole('radiogroup', { name: 'Тема' }).getByRole('radio').nth(mode)
    await theme.click()
    await expect(theme).toBeChecked()
    const bg = await menu(page).evaluate(node => getComputedStyle(node).backgroundColor)
    await expect(profile).toHaveCSS('background-color', bg)
    for (const track of await profile.getByRole('radiogroup').all()) {
      await expect(track).not.toHaveCSS('background-color', bg)
      await expect(track).not.toHaveCSS('background-color', transparent)
    }
  }
  await page.keyboard.press('Escape')
  await expect(profile).toBeHidden()

  await button(menu(page), 'Контакты').click()
  await expect(title(page)).toHaveText('Контакты')
  await button(rail(page), 'Задачи').hover()
  await expect(page.getByRole('tooltip')).toHaveText('Задачи')
  await button(rail(page), 'Задачи').click()
  await expect(title(page)).toHaveText('Мои задачи')
  await expect(button(viewTabs(page), 'Поиск')).toBeVisible()
  await expect(button(menu(page), 'Контакты')).toHaveCount(0)
  await button(rail(page), 'Календарь').click()
  const source = menu(page).getByRole('checkbox').first()
  const before = await source.isChecked()
  await source.click()
  expect(await source.isChecked()).toBe(!before)
  await button(rail(page), 'CRM').click()
  await expect(button(menu(page), 'Сделки')).toBeVisible()
})

test('dragging the menu through its collapse threshold and back keeps a usable keyboard separator', async ({ page }) => {
  const grip = page.getByRole('separator', { name: /меню/i })
  const drag = async (delta: number) => {
    const { x, y, width, height } = (await grip.boundingBox())!
    await page.mouse.move(x + width / 2, y + height / 2)
    await page.mouse.down()
    await page.mouse.move(x + width / 2 + delta, y + height / 2, { steps: 12 })
    await page.mouse.up()
  }
  await expect(grip).toHaveAttribute('aria-orientation', 'vertical')
  await drag(-200)
  await expect(menu(page)).toHaveCSS('width', '48px')
  await expect.poll(async () => (await viewTabs(page).boundingBox())!.y).toBe(0)
  await expect(button(menu(page), 'Развернуть меню')).toBeVisible()
  await drag(240)
  const width = (await menu(page).boundingBox())!.width
  expect(width).toBeGreaterThan(260)
  await grip.press('ArrowLeft')
  expect((await menu(page).boundingBox())!.width).toBeLessThan(width)
  await grip.press('ArrowRight')
  await expect(menu(page)).toHaveCSS('width', width + 'px')
  await grip.press('Enter')
  await expect(menu(page)).toHaveCSS('width', '48px')
  await button(menu(page), 'Развернуть меню').click()
  await expect(menu(page)).toHaveCSS('width', width + 'px')
})

test('view search filters the current table and offers five other matches plus all results', async ({ page }) => {
  const list = page.getByRole('listbox')
  const rows = page.locator('main tbody tr')
  await button(viewTabs(page), 'Поиск').click()
  await expect(search(page)).toBeFocused()
  await expect(list).toBeHidden()
  await search(page).fill('студия')
  await expect(rows).toHaveCount(6)
  await expect(rows.last()).toContainText(records.deal6)
  const suggestions = list.locator('[data-search-record]')
  await expect(suggestions).toHaveCount(5)
  await expect(suggestions.first()).toContainText(records.contact1)
  await expect(suggestions.filter({ hasText: records.deal1 })).toHaveCount(0)
  await list.getByRole('option', { name: /Все результаты/ }).click()
  await expect(title(page)).toHaveText('Результаты поиска · студия')
  await expect(list).toBeHidden()
  await expect(rows.filter({ hasText: records.contact6 }).first()).toBeVisible()
  await expect(rows.filter({ hasText: records.deal1 })).toHaveCount(1)
  await expect(button(rail(page), 'Поиск')).toHaveCount(0)
  await button(menu(page), 'Сделки').click()
  await expect(rows).toHaveCount(8)
  await expect(button(viewTabs(page), 'Поиск')).toBeVisible()
})

test('view search keeps a query on blur, resets on Escape and opens another object with Enter', async ({ page }) => {
  await button(menu(page), 'Свернуть меню').click()
  await expect(menu(page)).toHaveCSS('width', '48px')
  const trigger = button(viewTabs(page), 'Поиск')
  await trigger.click()
  await expect(search(page)).toBeFocused()
  await search(page).fill('zzz-no-match')
  await expect(page.getByText(records.empty).first()).toBeVisible()
  await search(page).blur()
  await expect(page.getByRole('listbox')).toBeHidden()
  await expect(search(page)).toHaveValue('zzz-no-match')
  await search(page).focus()
  await expect(search(page)).toHaveAttribute('aria-expanded', 'true')
  await search(page).press('Escape')
  await expect(search(page)).toHaveAttribute('aria-expanded', 'false')
  await search(page).press('Escape')
  await expect(trigger).toBeFocused()
  await expect(page.locator('main tbody tr')).toHaveCount(8)
  await trigger.click()
  await search(page).fill('соня левина')
  await expect(page.getByRole('option').filter({ hasText: records.contact3 })).toBeVisible()
  await search(page).press('Enter')
  await expect(title(page)).toHaveText(records.contact3)
  await expect(viewTabs(page)).toHaveCount(0)
  await expect(button(rail(page), 'Поиск')).toHaveCount(0)
  await button(menu(page), 'Контакты').click()
  await expect(button(page.getByRole('table'), records.contact3)).toBeVisible()
  await expect(title(page)).toHaveText('Контакты')
})

test('the table and view pills align at the top and keep independent vertical spacing', async ({ page }) => {
  const table = page.getByRole('table')
  const top = (await page.getByTestId('work-area').boundingBox())!
  const bar = (await page.locator('[data-shell=views]').boundingBox())!
  expect(bar).toMatchObject({ x: top.x, y: 0, width: top.width, height: 40 })
  const inset = { x: top.x + 10, y: bar.y + bar.height + 5, width: top.width - 20 }
  const pills = viewTabs(page).getByRole('tablist').locator('..')
  await expect.poll(() => pills.boundingBox()).toMatchObject({ x: inset.x })
  await expect(viewTabs(page)).toHaveCSS('border-bottom-width', '0px')
  const expectTabPadding = async (padding: string) => {
    await expect(viewTabs(page)).toHaveCSS('padding-left', padding)
    await expect(viewTabs(page)).toHaveCSS('padding-right', padding)
    await expect.poll(async () => (await viewTabs(page).boundingBox())!.y).toBe(0)
  }
  await expectTabPadding('10px')
  await expect(table).toHaveCSS('border-top-width', '0px')
  await expect.poll(() => table.boundingBox()).toMatchObject(inset)
  const area = page.getByTestId('work-area').locator('.shell-inset')
  await expect(area).toHaveCSS('padding-top', '5px')
  await expect(area).toHaveCSS('padding-bottom', '5px')
  await expect(area).toHaveCSS('background-color', await viewTabs(page).evaluate(node => getComputedStyle(node).backgroundColor))
  const pager = page.getByRole('navigation', { name: 'Страницы записей' })
  await expect(area.locator('[data-table-frame]')).toHaveCSS('border-radius', '8px')
  await expect(pager).toContainText('Всего записей')
  await expect(pager.getByRole('button', { name: 'Следующая страница' })).toBeDisabled()

  await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
  const panel = page.getByRole('complementary', { name: 'Настройки макета' })
  await panel.getByRole('tab', { name: 'Вкладки' }).click()
  await panel.getByRole('slider', { name: 'Боковые отступы панели' }).press('ArrowRight')
  await expectTabPadding('11px')
  await expect.poll(() => table.boundingBox()).toMatchObject(inset)

  await panel.getByRole('tab', { name: 'Общее' }).click()
  await panel.getByRole('slider', { name: 'Боковые отступы рабочей области' }).press('ArrowRight')
  await expect.poll(() => table.boundingBox()).toMatchObject({
    x: inset.x + 1, y: inset.y, width: inset.width - 2,
  })
  await expect(area).toHaveCSS('padding-bottom', '5px')
  await panel.getByRole('slider', { name: 'Вертикальные отступы рабочей области' }).press('ArrowRight')
  await expect(area).toHaveCSS('padding-top', '6px')
  await expect(area).toHaveCSS('padding-bottom', '6px')
  await expectTabPadding('11px')
  await expect(table).toHaveCSS('border-top-width', '0px')
  await page.keyboard.press('Escape')
  for (const name of ['Список', 'Канбан', 'Календарь']) {
    await viewTab(page, name).click()
    await expect(area).toHaveCSS('padding-top', '6px')
    await expect(area).toHaveCSS('padding-left', '11px')
  }
  await viewTab(page, 'Таблица').click()
  await expect(area).toHaveCSS('padding-top', '6px')
})

test('floating settings preserve layout, synchronize the logo and toggle updates and theme', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const layout = await viewTabs(page).boundingBox()
  const background = await rail(page).evaluate(node => getComputedStyle(node).backgroundColor)
  const menuBackground = await menu(page).evaluate(node => getComputedStyle(node).backgroundColor)
  await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
  await expect.poll(() => viewTabs(page).boundingBox()).toEqual(layout)
  const panel = page.getByRole('complementary', { name: 'Настройки макета' })
  await panel.getByRole('slider', { name: 'Ширина панели разделов' }).press('End')
  await expect(rail(page)).toHaveCSS('width', '128px')
  await expect(button(rail(page), 'CRM')).toHaveCSS('width', '128px')
  await expect(button(rail(page), 'CRM')).toHaveCSS('height', '128px')
  await expect(page.locator('[data-shell=logo]')).toHaveCSS('height', '128px')
  await panel.getByRole('switch', { name: 'Есть обновления' }).click()
  await expect(button(rail(page), 'Обновления')).toHaveCount(0)
  await panel.getByRole('radio', { name: 'Тёмная тема' }).click()
  await expectNeutralPill(viewTabs(page).locator('[data-tab-pill]'))
  await expect(menu(page)).not.toHaveCSS('background-color', menuBackground)
  await expect(rail(page)).toHaveCSS('background-color', background)
  await expect(menu(page)).toHaveCSS('width', '260px')
  await panel.getByRole('tab', { name: 'Цвета' }).click()
  await button(panel, 'Фон разделов · slate-700').click()
  await expect(rail(page)).not.toHaveCSS('background-color', background)
  await panel.getByRole('radio', { name: 'Светлая тема' }).click()
  await expect(rail(page)).toHaveCSS('background-color', background)
  await expect(menu(page)).toHaveCSS('background-color', menuBackground)
  const copySettings = async () => {
    await button(panel, 'Скопировать всё').click()
    await expect(button(panel, 'Скопировано')).toBeVisible()
    return JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
  }
  expect(await copySettings()).toMatchObject({
    sizes: { rail: 128 }, colors: { dark: { railBg: { shade: '700' } } }, updates: false,
  })
  await button(panel, 'Сбросить всё').click()
  await expect(rail(page)).toHaveCSS('width', '64px')
  await expect(button(rail(page), 'Обновления')).toBeVisible()
  expect(await copySettings()).toMatchObject({
    sizes: {
      rail: 64, railButton: 64, railIcon: 25, railGap: 0,
      menu: 260, compact: 48, menuButton: 32, menuIcon: 18, menuGap: 4, searchHeight: 32, logo: 32,
      searchWidth: 440, searchMaxHeight: 600, popupWidth: 320, sideGutter: 10, gutter: 5,
    },
    colors: {
      light: {
        railBg: { palette: 'slate', shade: '950' },
        railHover: { palette: 'slate', shade: '900' }, railActive: { palette: 'slate', shade: '800' },
        page: { palette: 'neutral', shade: '100' }, menuBg: { palette: 'neutral', shade: 'white' },
        tabBg: { palette: 'neutral', shade: 'white' }, recordHeaderInk: { palette: 'neutral', shade: '700' },
      },
      dark: {
        railBg: { palette: 'slate', shade: '950' },
        railHover: { palette: 'slate', shade: '800' }, railActive: { palette: 'slate', shade: '900' },
        menuBg: { palette: 'slate', shade: '900' }, tabBg: { palette: 'slate', shade: '950' },
      },
    },
    updates: true,
  })
})

test('palette roles preserve each shade, direct colors and the other theme across previews', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const panel = page.getByRole('complementary', { name: 'Настройки макета' })
  const initials = button(menu(page), 'Меню пользователя').getByText('АЖ', { exact: true })
  const logo = page.locator('[data-shell=logo] span').first()
  const color = (node: Locator) => node.evaluate(el => getComputedStyle(el).color)
  const background = (node: Locator) => node.evaluate(el => getComputedStyle(el).backgroundColor)
  const choose = (role: string, name: string) => panel.getByRole('radiogroup', { name: role })
    .getByRole('radio', { name, exact: true }).click()
  const group = (name: string) => panel.getByRole('tab', { name, exact: true }).click()
  const assign = (name: string, target: string) =>
    panel.getByRole('combobox', { name: name + ' · Источник цвета' }).selectOption(target)
  const railBackground = await background(rail(page))
  const original = await color(initials)
  const originalLogo = await color(logo)

  await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
  await group('Цвета')
  await expect(panel.getByRole('radiogroup', { name: 'Neutral' }).getByRole('radio')).toHaveCount(9)
  await choose('Neutral', 'stone')
  await expect(rail(page)).toHaveCSS('background-color', railBackground)
  await choose('Primary', 'teal')
  await expect(initials).not.toHaveCSS('color', original)
  await expect(logo).not.toHaveCSS('color', originalLogo)
  const logoColor = await color(logo)
  const primaryColor = await color(initials)
  expect(primaryColor).not.toBe(logoColor)

  await group('Общее')
  await assign('Инициалы', 'role.secondary')
  await button(panel, 'Инициалы · slate-600').click()
  await choose('Secondary', 'violet')
  await expect(initials).toHaveCSS('color', await background(button(panel, 'Инициалы · violet-600')))
  await expect(logo).toHaveCSS('color', logoColor)
  await group('Меню')
  await assign('Логотип', 'teal')
  await choose('Primary', 'rose')
  await expect(logo).toHaveCSS('color', logoColor)
  await choose('Primary', 'teal')
  await group('Таблицы и списки')
  await assign('Фон строки', 'role.primary')
  await button(panel, 'Фон строки · teal-50').click()
  const row = page.getByRole('table').locator('tbody tr').first()
  const fill = await background(button(panel, 'Фон строки · teal-50'))
  await expect(row).toHaveCSS('background-color', fill)
  await row.hover({ position: { x: 8, y: 8 } })
  await expect(row).not.toHaveCSS('background-color', fill)

  await button(panel, 'Скопировать всё').click()
  await expect(button(panel, 'Скопировано')).toBeVisible()
  expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toMatchObject({
    roles: { light: { neutral: 'stone', primary: 'teal', secondary: 'violet' } },
    colors: {
      light: {
        avatar: { role: 'secondary', palette: 'violet', shade: '600' },
        logo: { palette: 'teal', shade: '600' },
        railBg: { palette: 'slate', shade: '950' },
      },
      dark: { avatar: { role: 'primary', palette: 'blue', shade: '500' } },
    },
  })

  await page.goto('/e2e/components.html?records')
  await expect(page.getByRole('table').locator('tbody tr').first()).toHaveCSS('background-color', fill)
  await page.goto('/e2e/components.html?primitives')
  const mark = page.getByRole('switch', { checked: true }).first().locator('span').first()
  await expect(mark).toHaveCSS('background-color', primaryColor)
  await page.goto('/e2e/components.html?shell')
  await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
  await button(panel, 'Сбросить всё').click()
  await expect(initials).toHaveCSS('color', original)
  await expect(logo).toHaveCSS('color', originalLogo)
})

test('the compact menu and view actions stay accessible on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 })
  await expect(menu(page)).toHaveCSS('width', '48px')
  await expect.poll(async () => (await viewTabs(page).boundingBox())!.y).toBe(0)
  const views = page.locator('[data-shell=views]')
  await expect(button(views, 'Новая запись')).toBeInViewport({ ratio: 1 })
  await expect(button(views, 'Поиск')).toBeInViewport({ ratio: 1 })
  await expect(button(rail(page), 'Уведомления')).toBeInViewport({ ratio: 1 })
  const account = button(menu(page), 'Меню пользователя')
  await expect(account).toHaveAccessibleDescription(records.contact1)
  await expect(account).toHaveText('АЖ')
  await expect.poll(() => page.getByRole('table').boundingBox()).toMatchObject({
    x: 64 + 48 + 10, y: await views.evaluate(node => node.getBoundingClientRect().bottom + 5),
  })
  await button(menu(page), 'Меню пользователя').click()
  await page.keyboard.press('Escape')
  await addView(page, 'Список')
  await expect(button(views, 'Настройки представления')).toBeInViewport({ ratio: 1 })
  await expect(page.getByTestId('work-area').locator('.shell-inset')).toHaveCSS('padding-top', '5px')
})

test('small windows keep access to the account, search and records at maximum sidebar sizes', async ({ page }) => {
  await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
  const panel = page.getByRole('complementary', { name: 'Настройки макета' })
  for (const [tab, name] of [
    ['Разделы', 'Ширина панели разделов'], ['Меню', 'Ширина свёрнутого меню'],
  ]) {
    await panel.getByRole('tab', { name: tab, exact: true }).click()
    await panel.getByRole('slider', { name, exact: true }).press('End')
  }
  await page.keyboard.press('Escape')
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 690 })
    await expect(menu(page)).toHaveCSS('width', '84px')
    await expect(title(page)).toHaveAccessibleName('Сделки')
    for (const action of [
      button(menu(page), 'Меню пользователя'), button(viewTabs(page), 'Поиск'), button(viewTabs(page), 'Новая запись'),
    ]) {
      await expect(action).toBeInViewport({ ratio: 1 })
    }
    await button(rail(page), 'Уведомления').click()
    await expect(page.getByText('Новых уведомлений нет', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
  }
  await button(page.getByRole('table'), records.deal1).click()
  await expect(title(page)).toHaveText(records.deal1)
  const back = button(menu(page), 'Сделки')
  await expect(back).toBeInViewport({ ratio: 1 })
  await back.click()
  await expect(title(page)).toHaveText('Сделки')
})

test('calendar sources filter records and keep the same checks in the compact menu', async ({ page }) => {
  await button(rail(page), 'Календарь').click()
  const source = menu(page).getByRole('checkbox', { name: 'Мои задачи', exact: true })
  const month = page.getByRole('region', { name: 'Календарь' })
  await expect(month.locator('[data-date][aria-current=date]')).toHaveCount(1)
  const event = month.getByRole('button', { name: records.event1 })
  await expect(event).toContainText('Мои задачи')
  await expect(event).toHaveCSS('border-left-width', '2px')
  await expect(event).toHaveCSS('border-left-color', transparent)
  await expect(event).toHaveCSS('background-origin', 'border-box')
  await expect(event).toHaveCSS('background-size', '2px 100%')
  await expect(month.locator('.calendar-day-header')).toHaveCount(7)
  await expect(month.locator('[data-date]')).toHaveCount(42)
  await button(month, 'Следующий месяц').click()
  await expect(event).toHaveCount(0)
  await button(month, 'Сегодня').click()
  await expect(event).toBeVisible()
  await source.click()
  await expect(event).toHaveCount(0)
  await button(menu(page), 'Свернуть меню').click()
  await expect(source).not.toBeChecked()
  await source.hover()
  await expect(page.getByRole('tooltip')).toHaveText('Мои задачи')
  await source.click()
  await expect(event).toBeVisible()
})

test('the account menu switches language without losing the open record', async ({ page }) => {
  await button(menu(page), 'Контакты').click()
  await button(page.getByRole('table'), records.contact3).click()
  await button(menu(page), 'Меню пользователя').click()
  await page.getByRole('radio', { name: 'English' }).click()
  await page.keyboard.press('Escape')
  await expect(title(page)).toHaveText(english.contact3)
  await button(menu(page), 'Contacts').click()
  await expect(button(page.getByRole('table'), english.contact3)).toBeVisible()
  await button(rail(page), 'Notifications').click()
  await expect(page.getByText('No new notifications', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await button(rail(page), 'Chats').click()
  await expect(page.getByText('No unread messages', { exact: true })).toBeVisible()
})

const viewTabs = (page: Page) => page.locator('[data-shell=views]')
const viewTab = (page: Page, name: string) => viewTabs(page).getByRole('tab', { name, exact: true })
const chooser = (page: Page, name: string) => page.getByRole('combobox', { name, exact: true })
async function choose(page: Page, label: string, value: string) {
  await chooser(page, label).click()
  await page.getByRole('option', { name: value, exact: true }).click()
}

async function openViewKinds(page: Page) {
  await button(viewTabs(page), 'Настройки представления').click()
  await page.getByRole('menuitem', { name: 'Добавить', exact: true }).hover()
}

async function addView(page: Page, kind: string, name = kind + ' 2') {
  await openViewKinds(page)
  await page.getByRole('menuitem', { name: kind, exact: true }).click()
  await expect(viewTab(page, name)).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

async function viewMenu(page: Page, name: string) {
  await viewTab(page, name).hover()
  await button(viewTabs(page), 'Настройки представления').click()
  await expect(page.getByRole('menu')).toBeVisible()
}

async function editView(page: Page, name: string) {
  await viewMenu(page, name)
  await page.getByRole('menuitem', { name: 'Настройки представления' }).click()
  await expect(page.getByRole('dialog', { name: 'Настройки представления' })).toBeVisible()
}

test('active view tabs keep a softer hover than the raised control color in both themes', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const tabs = viewTabs(page)
  const indicator = tabs.locator('[data-tab-pill]')
  for (const dark of [false, true]) {
    if (dark) {
      await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
      await page.getByRole('radio', { name: 'Тёмная тема' }).click()
    }
    const selected = tabs.getByRole('tab', { selected: true })
    await viewTab(page, 'Список').hover()
    const fill = () => indicator.evaluate(el => {
      // Read pixels in sRGB regardless of the theme's CSS color notation.
      const ctx = document.createElement('canvas').getContext('2d')!
      ctx.fillStyle = getComputedStyle(el).backgroundColor
      ctx.fillRect(0, 0, 1, 1)
      return Array.from(ctx.getImageData(0, 0, 1, 1).data)
    })
    const rest = await fill()
    await selected.hover()
    const active = await fill()
    const delta = active.slice(0, 3).map((channel, i) => channel - rest[i])
    expect(delta.every(change => change > 0 && change < 12)).toBe(true)
    expect(active[3]).toBe(255)
    await expect(selected.locator('..')).toHaveCSS('background-color', transparent)
  }
})

test('CRM view tabs share a single trailing menu and switch the same records with mouse or keyboard', async ({ page }) => {
  const tabs = viewTabs(page)
  const settings = button(tabs, 'Настройки представления')
  await expect(tabs.getByRole('tab')).toHaveText(['Таблица', 'Список', 'Канбан', 'Календарь'])
  await expect(settings).toHaveCount(1)
  const table = viewTab(page, 'Таблица')
  const list = viewTab(page, 'Список')
  const indicator = tabs.locator('[data-tab-pill]')
  const strip = tabs.getByRole('tablist')
  const before = await table.boundingBox()
  await expect.poll(() => indicator.boundingBox()).toEqual(before)
  await expect(indicator).not.toHaveCSS('background-color', transparent)
  await expect(button(tabs, 'Добавить представление')).toHaveCount(0)
  await expect(strip.getByRole('button')).toHaveCount(0)
  await expect(strip.locator('..').getByRole('button')).toHaveCount(1)
  await list.hover()
  await expect(settings).toHaveCSS('opacity', '1')
  await expect(list.locator('..')).not.toHaveCSS('background-color', transparent)
  await expectNeutralPill(indicator)
  await checkEllipsis(settings)
  await expect(list.locator('..')).toHaveCSS('background-color', transparent)
  await table.hover()
  await expect(settings).toHaveCSS('opacity', '1')
  await expect(table.locator('..')).toHaveCSS('background-color', transparent)
  await expect(table).toHaveCSS('padding-left', '10px')
  await expect(table).toHaveCSS('padding-right', '10px')
  expect(await table.boundingBox()).toEqual(before)
  const dots = (await settings.boundingBox())!
  const last = (await viewTab(page, 'Календарь').boundingBox())!
  expect(dots.width).toBe(23)
  expect(dots.x).toBe(last.x + last.width)
  expect((await list.boundingBox())!.x).toBe(before!.x + before!.width)
  await page.mouse.move(10, 10)
  await viewTab(page, 'Таблица').press('ArrowRight')
  await expect(viewTab(page, 'Список')).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => indicator.boundingBox()).toEqual(await list.boundingBox())
  expect(await settings.boundingBox()).toEqual(dots)
  await expect(page.locator('main [data-record]')).toHaveCount(8)
  await page.keyboard.press('Tab')
  await expect(settings).toBeFocused()
  await expect(settings).toHaveCSS('opacity', '1')
  await page.keyboard.press('Enter')
  await page.getByRole('menuitem', { name: 'Настройки представления' }).press('Enter')
  await choose(page, 'Группировка', 'Ответственный')
  await button(page.getByRole('dialog'), 'Сохранить').click()
  await expect(page.locator('main [data-group]')).toHaveCount(3)
  const board = viewTab(page, 'Канбан')
  await board.hover()
  const tile = board.locator('..')
  await expect(tile).not.toHaveCSS('background-color', transparent)
  await expect.poll(() => tile.evaluate(node => node.getAnimations().length)).toBe(0)
  const radius = await tile.evaluate(node => getComputedStyle(node).borderRadius)
  expect(radius).not.toBe('0px')
  // Capture the first frame of the real click. Waiting for the indicator to
  // arrive would hide any leftover hover fill underneath its destination.
  const firstFrame = await board.evaluateHandle(node => {
    const frame = { selected: false, background: '', radius: '' }
    node.addEventListener('click', () => requestAnimationFrame(() => {
      const style = getComputedStyle(node.parentElement!)
      frame.selected = node.getAttribute('aria-selected') === 'true'
      frame.background = style.backgroundColor
      frame.radius = style.borderRadius
    }), { once: true })
    return frame
  })
  await board.click()
  await expect.poll(() => firstFrame.jsonValue()).toEqual({ selected: true, background: transparent, radius })
  await expect.poll(() => indicator.boundingBox()).toEqual(await board.boundingBox())
  await expect(page.locator('main [data-column]')).toHaveCount(5)
  await viewTab(page, 'Календарь').click()
  await expect(page.getByRole('region', { name: 'Календарь' }).locator('[data-date][aria-current=date]')).toHaveCount(1)
  await button(page.locator('main'), records.deal1).click()
  await expect(viewTabs(page)).toHaveCount(0)
  await button(menu(page), 'Сделки').click()
  await expect(viewTab(page, 'Календарь')).toHaveAttribute('aria-selected', 'true')
  await viewTab(page, 'Список').click()
  await expect(page.locator('main [data-group]')).toHaveCount(3)
})

test('reorder view tabs without switching records and keep the order for this object', async ({ page }) => {
  const tabs = viewTabs(page).getByRole('tab')
  const calendar = viewTab(page, 'Календарь')
  const table = viewTab(page, 'Таблица')
  const list = viewTab(page, 'Список')
  await calendar.dragTo(table, { targetPosition: { x: 10, y: 15 }, steps: 20 })
  await expect(tabs).toHaveText(['Календарь', 'Таблица', 'Список', 'Канбан'])
  await expect(table).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('table')).toBeVisible()

  await list.click()
  await page.keyboard.press('Shift+ArrowLeft')
  const order = ['Календарь', 'Список', 'Таблица', 'Канбан']
  await expect(tabs).toHaveText(order)
  await expect(list).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(table).toHaveAttribute('aria-selected', 'true')
  await page.reload()
  await expect(tabs).toHaveText(order)
  await button(menu(page), 'Контакты').click()
  await expect(tabs).toHaveText(['Таблица', 'Список', 'Канбан'])
})

test('new tabs use the object’s available layouts and unique localized names', async ({ page }) => {
  await button(menu(page), 'Контакты').click()
  await openViewKinds(page)
  const kinds = page.getByRole('menu', { name: 'Добавить', exact: true })
  await expect(kinds.getByRole('menuitem')).toHaveText(['Таблица', 'Список', 'Канбан'])
  await page.getByRole('menuitem', { name: 'Канбан' }).click()
  await expect(viewTab(page, 'Канбан 2')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('main [data-column]')).toHaveCount(5)
  await editView(page, 'Канбан 2')
  await chooser(page, 'Вид').click()
  await expect(page.getByRole('option')).toHaveText(['Таблица', 'Список', 'Канбан'])
  await page.keyboard.press('Escape')
  await button(page.getByRole('dialog'), 'Отмена').click()
  await addView(page, 'Канбан', 'Канбан 3')
  await expect(button(viewTabs(page), 'Другие представления')).toHaveCount(0)
  await button(menu(page), 'Проекты').click()
  await addView(page, 'Календарь')
  await expect(page.getByRole('region', { name: 'Календарь' })).toBeVisible()
  await button(menu(page), 'Меню пользователя').click()
  await page.getByRole('radio', { name: 'English' }).click()
  await page.keyboard.press('Escape')
  await button(viewTabs(page), 'View settings').press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Add', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('menuitem', { name: 'Table' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('menuitem', { name: 'List' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(viewTab(page, 'List 2')).toHaveAttribute('aria-selected', 'true')
  await expect(viewTabs(page).getByRole('tab')).toHaveCount(5)
  await button(viewTabs(page), 'Other views').click()
  await page.getByRole('menuitem', { name: 'Календарь 2' }).click()
  await expect(viewTab(page, 'Календарь 2')).toHaveAttribute('aria-selected', 'true')
  await expect(viewTab(page, 'List 2')).toHaveCount(0)
})

test('the active tab keeps its settings on screen after resizing and renaming', async ({ page }) => {
  const last = viewTab(page, 'Календарь')
  await last.click()
  await page.setViewportSize({ width: 390, height: 720 })
  const settings = button(viewTabs(page), 'Настройки представления')
  await expect(last).toBeInViewport({ ratio: 1 })
  await expect(settings).toBeInViewport({ ratio: 1 })
  await viewMenu(page, 'Календарь')
  await page.getByRole('menuitem', { name: 'Переименовать вкладку' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const editor = viewTabs(page).getByRole('textbox', { name: 'Название представления' })
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue('Календарь')
  await editor.fill('Все события календаря на текущий месяц')
  await editor.press('Enter')
  await expect(editor).toHaveCount(0)
  await expect(settings).toBeInViewport({ ratio: 1 })
  await expect(viewTab(page, 'Все события календаря на текущий месяц')).toHaveAttribute('aria-selected', 'true')
})

test('personal views retain distinct filters, sorting and selection per object after reload', async ({ page }) => {
  const dialog = page.getByRole('dialog')
  const rows = page.locator('tbody tr')
  await addView(page, 'Таблица')
  await editView(page, 'Таблица 2')
  await dialog.getByRole('textbox', { name: 'Название представления' }).clear()
  await button(dialog, 'Сохранить').click()
  await expect(page.getByRole('tooltip', { name: 'Укажите название' })).toBeVisible()
  await dialog.getByRole('textbox', { name: 'Название представления' }).fill('Студии')
  await dialog.getByRole('textbox', { name: 'Фильтр по тексту' }).fill('студия')
  await choose(page, 'Сортировка', 'Сумма')
  await choose(page, 'Порядок', 'По убыванию')
  await button(dialog, 'Сохранить').click()
  await expect(viewTab(page, 'Студии')).toHaveAttribute('aria-selected', 'true')
  await expect(rows).toHaveCount(6)
  await expect(rows.first()).toContainText(records.deal1)
  await page.getByRole('columnheader', { name: 'Сумма' }).getByRole('button').click()
  await page.getByRole('columnheader', { name: 'Сумма' }).getByRole('button').click()
  await expect(rows.first()).toContainText(records.deal3)
  await viewTab(page, 'Таблица').click()
  await expect(rows).toHaveCount(8)
  await expect(rows.first()).toContainText(records.deal1)
  await viewTab(page, 'Студии').click()
  await button(menu(page), 'Контакты').click()
  await expect(viewTab(page, 'Студии')).toHaveCount(0)
  await button(menu(page), 'Сделки').click()
  await page.reload()
  await expect(viewTab(page, 'Студии')).toHaveAttribute('aria-selected', 'true')
  await expect(rows.first()).toContainText(records.deal3)
  await viewMenu(page, 'Студии')
  await expect(page.getByRole('menuitem')).toHaveText(['Добавить', 'Переименовать вкладку', 'Настройки представления', 'Удалить представление'])
  await expect(page.getByRole('menu').getByRole('separator')).toHaveCount(2)
  await page.getByRole('menuitem', { name: 'Удалить представление' }).click()
  await button(dialog, 'Подтвердить удаление').click()
  await expect(viewTab(page, 'Студии')).toHaveCount(0)
  await expect(viewTab(page, 'Календарь')).toHaveAttribute('aria-selected', 'true')
  await page.reload()
  await expect(viewTab(page, 'Календарь')).toHaveAttribute('aria-selected', 'true')
  await viewTab(page, 'Таблица').click()
  await expect(rows).toHaveCount(8)
})

async function switchViewer(page: Page, value: string) {
  await button(menu(page), 'Меню пользователя').click()
  const profile = button(page.getByRole('dialog'), 'Профиль')
  if (await profile.getAttribute('aria-expanded') === 'false') await profile.click()
  await choose(page, 'Пользователь в примере', value)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

test('a recipient can sort a shared table after reordering the same view as a list', async ({ page }) => {
  const dialog = page.getByRole('dialog')
  const name = 'Общие сделки'
  await addView(page, 'Список')
  await editView(page, 'Список 2')
  await dialog.getByRole('textbox', { name: 'Название представления' }).fill(name)
  await choose(page, 'Доступ', 'Общее')
  await button(dialog, 'Сохранить').click()

  await switchViewer(page, records.contact2)
  await viewTab(page, name).click()
  await dragDeal(page, 2, dealRecord(page, 1))
  await expectDealOrder(page.locator('main'), 2, 1, 3, 4, 5, 6, 7, 8)

  await switchViewer(page, records.contact1 + ' · Администратор')
  await editView(page, name)
  await choose(page, 'Вид', 'Таблица')
  await button(dialog, 'Сохранить').click()
  await switchViewer(page, records.contact2)
  const amount = page.getByRole('columnheader', { name: 'Сумма' })
  const first = page.locator('main tbody tr').first()
  await expect(first).toContainText(records.deal2)
  await amount.getByRole('button').click()
  await expect(amount).toHaveAttribute('aria-sort', 'ascending')
  await expect(first).toContainText(records.deal3)

  await switchViewer(page, records.contact1 + ' · Администратор')
  await expect(amount).not.toHaveAttribute('aria-sort')
  await expect(first).toContainText(records.deal1)
})

test('a shared preset and a targeted personal view have different audiences', async ({ page }) => {
  const dialog = page.getByRole('dialog')
  const name = dialog.getByRole('textbox', { name: 'Название представления' })
  await addView(page, 'Канбан')
  await editView(page, 'Канбан 2')
  await name.fill('Для всех')
  await choose(page, 'Группировка', 'Ответственный')
  await choose(page, 'Доступ', 'Общее')
  await expect(dialog.getByRole('checkbox')).toHaveCount(0)
  await button(dialog, 'Сохранить').click()
  await expect(page.locator('main [data-column]')).toHaveCount(3)
  await switchViewer(page, records.contact2)
  await expect(viewTab(page, 'Для всех')).toBeVisible()
  await expect(viewTab(page, 'Для всех').locator('svg')).toHaveCount(1)
  await addView(page, 'Таблица')
  await editView(page, 'Таблица 2')
  await expect(chooser(page, 'Доступ')).toHaveCount(0)
  await name.fill('Для двоих')
  await dialog.getByRole('checkbox', { name: records.contact3 }).click()
  await button(dialog, 'Сохранить').click()
  await switchViewer(page, records.contact3)
  await button(viewTabs(page), 'Другие представления').click()
  await page.getByRole('menuitem', { name: 'Для двоих' }).click()
  await viewMenu(page, 'Для двоих')
  await expect(page.getByRole('menuitem')).toHaveText(['Добавить', 'Сохранить личную копию'])
  await page.getByRole('menuitem', { name: 'Сохранить личную копию' }).click()
  await expect(button(dialog, 'Сохранить личную копию')).toBeVisible()
  await expect(button(dialog, 'Удалить представление')).toHaveCount(0)
  await button(dialog, 'Отмена').click()
  await switchViewer(page, records.contact1 + ' · Администратор')
  await expect(viewTab(page, 'Для двоих')).toHaveCount(0)
  await expect(viewTab(page, 'Для всех')).toHaveAttribute('aria-selected', 'true')
})

test('the view bar command creates a local record across views, separately from adding a tab', async ({ page }) => {
  const dialog = page.getByRole('dialog')
  const views = page.locator('[data-shell=views]')
  const actions = [button(views, 'Экспорт'), button(views, 'Импорт'), button(views, 'Новая запись')]
  for (const action of actions) await expect(action).toBeVisible()
  const boxes = await Promise.all(actions.map(action => action.boundingBox()))
  expect(boxes[0]!.x).toBeLessThan(boxes[1]!.x)
  expect(boxes[1]!.x).toBeLessThan(boxes[2]!.x)
  await expect(actions[0]).toHaveText('Экспорт')
  await expect(actions[1]).toHaveText('')
  await actions[1].hover()
  await expect(page.getByRole('tooltip')).toHaveText('Импорт')
  await actions[2].click()
  await dialog.getByRole('textbox', { name: 'Название' }).fill('Новая заявка')
  await button(dialog, 'Создать').click()
  await expect(title(page)).toHaveText('Новая заявка')
  await button(menu(page), 'Сделки').click()
  await expect(page.locator('main tbody tr')).toHaveCount(9)
  await viewTab(page, 'Список').click()
  await expect(button(page.locator('main'), 'Новая заявка')).toBeVisible()
  await expect(viewTabs(page).getByRole('tab')).toHaveCount(4)
})

test('both settings categories expose live tab tokens and reset them at the top of the workspace', async ({ page }) => {
  await button(page.locator('body'), 'Открыть настройки макета').click()
  const panel = page.getByRole('complementary', { name: 'Настройки макета' })
  const tabs = panel.getByRole('tab', { name: 'Вкладки' })
  await tabs.click()
  await panel.getByRole('slider', { name: 'Высота панели вкладок' }).press('ArrowRight')
  await expect(viewTabs(page)).toHaveCSS('height', '41px')
  await panel.getByRole('slider', { name: 'Значки вкладок' }).press('End')
  const active = viewTab(page, 'Таблица')
  await expect(active.locator('svg')).toHaveCSS('width', '25px')
  await panel.getByRole('slider', { name: 'Толщина линии вкладки' }).press('End')
  await expect(viewTabs(page).locator('[data-tab-pill]')).toHaveCSS('box-shadow', /0px 0px 0px 4px/)
  await panel.getByRole('slider', { name: 'Отступы внутри вкладки' }).press('Home')
  await active.hover()
  const text = (await active.locator('span').boundingBox())!
  const settings = (await button(viewTabs(page), 'Настройки представления').boundingBox())!
  expect(text.x + text.width).toBeLessThanOrEqual(settings.x)
  await panel.getByRole('tab', { name: 'Цвета' }).click()
  await tabs.click()
  const target = button(panel, 'Фон панели вкладок · neutral-200')
  await target.click()
  await expect(viewTabs(page)).toHaveCSS('background-color', await target.evaluate(node => getComputedStyle(node).backgroundColor))
  await button(panel, 'Сбросить всё').click()
  await expect(viewTabs(page)).toHaveCSS('height', '40px')
  await expect.poll(async () => (await viewTabs(page).boundingBox())!.y).toBe(0)
})

const dealRecord = (page: Page, id: number) => page.locator(`main [data-record="deals-${id}"]`)
const dragDeal = (page: Page, id: number, target: Locator) =>
  dealRecord(page, id).dragTo(target, { sourcePosition: { x: 6, y: 8 }, targetPosition: { x: 6, y: 8 }, steps: 12 })

async function expectDealOrder(container: Locator, ...ids: number[]) {
  await expect(container).toBeVisible()
  await expect.poll(() => container.locator('[data-record]').evaluateAll(items => items.map(item => item.dataset.record)))
    .toEqual(ids.map(id => 'deals-' + id))
}

test('calendar modes share event moves and use the same compact controls', async ({ page }) => {
  await viewTab(page, 'Календарь').click()
  const calendar = page.getByRole('region', { name: 'Календарь' })
  const bar = viewTabs(page)
  const today = button(bar, 'Сегодня')
  const period = bar.getByRole('combobox', { name: 'Период календаря' })
  const layout = bar.getByRole('combobox', { name: 'Вид календаря' })
  await expect(bar.getByRole('heading', { level: 2 })).not.toBeEmpty()
  await expect(period).toHaveText('Месяц', { useInnerText: true })
  await expect(layout).toHaveText('По дням', { useInnerText: true })
  await expect(calendar.getByRole('combobox')).toHaveCount(0)
  for (const property of ['height', 'font-size']) {
    const value = await today.evaluate((node, key) => getComputedStyle(node).getPropertyValue(key), property)
    await expect(period).toHaveCSS(property, value)
    await expect(layout).toHaveCSS(property, value)
  }
  const item = calendar.locator('.calendar-event').filter({ hasText: records.deal1 })
  const day = (value: string) => calendar.locator(`[data-date$="-${value}"]`).first()
  await item.dragTo(day('04'), { steps: 14 })
  await expect(day('04')).toContainText(records.deal1)
  await choose(page, 'Вид календаря', 'Расписание')
  await item.dragTo(day('10'), { steps: 16 })
  await choose(page, 'Период календаря', 'День')
  await expect(layout).toHaveText('Расписание', { useInnerText: true })
  await choose(page, 'Вид календаря', 'По часам')
  const timed = calendar.locator('.calendar-event').filter({ hasText: records.deal5 })
  await expect(timed).toContainText('10:00')
  const box = (await timed.boundingBox())!
  const hour = calendar.locator('.calendar-hour-lane[data-time="10:00:00"]')
  const distance = (await hour.boundingBox())!.height * 12
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y + distance, { steps: 14 })
  await page.mouse.up()
  // FullCalendar briefly keeps the drag mirror beside the original event.
  await expect(timed).toHaveCount(1)
  await expect(timed).toContainText('11:00')
  await choose(page, 'Период календаря', 'Неделя')
  await expect(layout).toHaveText('По часам', { useInnerText: true })
  await expect(timed).toContainText('13:00')
  await choose(page, 'Период календаря', 'Месяц')
  await expect(layout).toHaveText('По дням', { useInnerText: true })
  await expect(day('10')).toContainText(records.deal1)
  await viewTab(page, 'Список').click()
  await expect(today).toHaveCount(0)
  await expect(dealRecord(page, 1).locator('time')).toContainText('10')
})

test('task lists start nested, support dragging into a branch and honour saved flat mode', async ({ page }) => {
  const tasks = button(rail(page), 'Задачи')
  const task = (id: number) => page.locator(`main [data-record="personal-${id}"]`)
  const save = button(page.getByRole('dialog'), 'Сохранить')
  await tasks.click()
  await expect(button(viewTabs(page), 'Добавить представление').locator('.tabler-icon-plus')).toBeVisible()
  await viewTab(page, 'Список').click()
  await expect(task(8)).toHaveAttribute('aria-level', '4')
  await expect(task(1).locator('button[aria-expanded]')).toHaveText('1/2')

  const source = (await task(7).boundingBox())!
  const target = (await task(6).boundingBox())!
  await page.mouse.move(source.x + 5, source.y + source.height / 2)
  await page.mouse.down()
  const edge = source.y < target.y ? .1 : .9
  await page.mouse.move(target.x + 40, target.y + target.height * edge, { steps: 10 })
  await expect(task(6)).toHaveAttribute('data-drop-placement', 'inside')
  await page.mouse.up()
  await expect(task(7)).toHaveAttribute('data-parent', 'personal-6')

  await editView(page, 'Список')
  await choose(page, 'Группировка', 'Этап')
  await save.click()
  await expect(task(6)).toHaveAttribute('data-parent', 'personal-1')
  await expect(task(7)).toHaveAttribute('aria-level', '1')
  await editView(page, 'Список')
  await choose(page, 'Группировка', 'Без группировки')
  await save.click()
  await expect(task(7)).toHaveAttribute('data-parent', 'personal-6')

  await editView(page, 'Список')
  await page.getByRole('switch', { name: 'Иерархический список' }).click()
  await save.click()
  await page.reload()
  await tasks.click()
  await expect(task(8)).toBeVisible()
  await expect(task(8)).not.toHaveAttribute('aria-level')
})

test('hierarchical lists retain nesting across group and layout changes', async ({ page }) => {
  await viewTab(page, 'Список').click()
  await editView(page, 'Список')
  await page.getByRole('switch', { name: 'Иерархический список' }).click()
  await button(page.getByRole('dialog'), 'Сохранить').click()
  const branch = dealRecord(page, 1).locator('button[aria-expanded]')
  await expect(branch).toHaveText('2')
  await branch.click()
  await expect(dealRecord(page, 6)).toHaveCount(0)
  await branch.click()
  await expect(dealRecord(page, 6)).toHaveAttribute('data-parent', 'deals-1')
  await editView(page, 'Список')
  await choose(page, 'Группировка', 'Этап')
  await choose(page, 'Макет строки', 'Однострочный')
  await button(page.getByRole('dialog'), 'Сохранить').click()
  await page.reload()
  await expect(branch).toHaveText('1')
  await expect(dealRecord(page, 4)).toHaveAttribute('aria-level', '1')
  await expect(dealRecord(page, 6)).toHaveAttribute('data-parent', 'deals-1')
})

test('dragging a flat list row keeps the manual order in that view across tab changes', async ({ page }) => {
  await viewTab(page, 'Список').click()
  const list = page.locator('main')
  await expectDealOrder(list, 1, 2, 3, 4, 5, 6, 7, 8)
  const second = dealRecord(page, 2)
  const checkbox = second.getByRole('checkbox')
  await checkbox.click()
  await button(second, records.deal2).dragTo(dealRecord(page, 1), { targetPosition: { x: 100, y: 8 }, steps: 12 })
  await expect(checkbox).toBeChecked()
  await expectDealOrder(list, 2, 1, 3, 4, 5, 6, 7, 8)
  await viewTab(page, 'Таблица').click()
  await expect(page.locator('main tbody tr').first()).toContainText(records.deal1)
  await viewTab(page, 'Список').click()
  await expectDealOrder(list, 2, 1, 3, 4, 5, 6, 7, 8)
  await button(second, records.deal2).click()
  await expect(title(page)).toHaveText(records.deal2)
})

test('a single-line list can reorder a sorted subset without losing hidden rows', async ({ page }) => {
  const list = page.locator('main')
  const dialog = page.getByRole('dialog')
  const filter = dialog.getByRole('textbox', { name: 'Фильтр по тексту' })
  await viewTab(page, 'Список').click()
  await editView(page, 'Список')
  await choose(page, 'Макет строки', 'Однострочный')
  await choose(page, 'Сортировка', 'Сумма')
  await choose(page, 'Порядок', 'По убыванию')
  await filter.fill('студия')
  await button(dialog, 'Сохранить').click()
  await expectDealOrder(list, 1, 6, 4, 5, 2, 3)
  await dragDeal(page, 2, dealRecord(page, 6))
  await expectDealOrder(list, 1, 2, 6, 4, 5, 3)
  await editView(page, 'Список')
  await filter.clear()
  await button(dialog, 'Сохранить').click()
  await expectDealOrder(list, 1, 2, 6, 7, 4, 5, 8, 3)
  await editView(page, 'Список')
  await choose(page, 'Сортировка', 'Сумма')
  await button(dialog, 'Сохранить').click()
  await expectDealOrder(list, 3, 8, 2, 5, 4, 7, 6, 1)
})

test('dragging a row to a group header prepends it and changes its stage across views', async ({ page }) => {
  await viewTab(page, 'Список').click()
  await editView(page, 'Список')
  await choose(page, 'Группировка', 'Этап')
  await button(page.getByRole('dialog'), 'Сохранить').click()
  const active = page.locator('main [data-group=active]')
  const negotiation = page.locator('main [data-group=negotiation]')
  await expectDealOrder(active, 1, 6)
  await expectDealOrder(negotiation, 2, 7)
  await dragDeal(page, 6, negotiation.locator('button[aria-expanded]'))
  await expectDealOrder(active, 1)
  await expectDealOrder(negotiation, 6, 2, 7)
  await viewTab(page, 'Таблица').click()
  await expect(page.getByRole('row').filter({ hasText: records.deal6 })).toContainText('Согласование')
  await viewTab(page, 'Список').click()
  await expectDealOrder(negotiation, 6, 2, 7)
  await expectDealOrder(active, 1)
})

test('a kanban lane stays available as a drop target after its last card moves out', async ({ page }) => {
  await viewTab(page, 'Канбан').click()
  const incoming = page.locator('main [data-column=new]')
  const offer = page.locator('main [data-column=offer]')
  await expectDealOrder(incoming, 3, 8)
  await expectDealOrder(offer, 5)
  await button(dealRecord(page, 5), records.deal5).dragTo(dealRecord(page, 3), {
    targetPosition: { x: 100, y: 8 }, steps: 12,
  })
  await expectDealOrder(incoming, 5, 3, 8)
  await expectDealOrder(offer)
  await viewTab(page, 'Таблица').click()
  await expect(page.getByRole('row').filter({ hasText: records.deal5 })).toContainText('Новая')
  await viewTab(page, 'Канбан').click()
  await expectDealOrder(incoming, 5, 3, 8)
  await expectDealOrder(offer)
  await dragDeal(page, 3, offer.locator('[data-items]'))
  await expectDealOrder(incoming, 5, 8)
  await expectDealOrder(offer, 3)
  await viewTab(page, 'Таблица').click()
  await expect(page.getByRole('row').filter({ hasText: records.deal3 })).toContainText('Предложение')
})
