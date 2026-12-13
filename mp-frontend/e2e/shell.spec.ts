import { expect, test, type Locator, type Page } from '@playwright/test'
import english from '../resources/i18n/en/shell-search.json' with { type: 'json' }
import records from '../resources/i18n/ru/shell-search.json' with { type: 'json' }

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated story fixtures are only served by Vite.')

test.beforeEach(async ({ page }) => {
  await page.goto('/e2e/components.html?shell')
  await expect(header(page).getByRole('heading', { level: 1 })).toHaveText('Сделки')
  await page.evaluate(() => document.fonts.ready)
})

const rail = (page: Page) => page.locator('[data-shell=rail]')
const menu = (page: Page) => page.locator('[data-shell=menu]')
const header = (page: Page) => page.locator('[data-shell=header]')
const button = (parent: Locator, name: string) => parent.getByRole('button', { name, exact: true })
const search = (page: Page) => page.locator('input[role=combobox]').filter({ visible: true })

test('section and header actions are square, ordered and switch the contextual menu', async ({ page }) => {
  await expect(rail(page)).toHaveCSS('width', '64px')
  await expect(page.locator('[data-shell=logo]')).toHaveCSS('height', '64px')
  await expect(menu(page)).toHaveCSS('width', '260px')
  await expect(header(page)).toHaveCSS('height', '48px')
  await expect(menu(page)).not.toHaveCSS('box-shadow', 'none')
  const title = header(page).getByRole('heading', { level: 1 })
  const parent = header(page).getByRole('link', { name: 'CRM' })
  await expect(title).toHaveCSS('font-size', await parent.evaluate(node => getComputedStyle(node).fontSize))
  await expect(title).toHaveCSS('font-weight', '700')
  const bar = (await rail(page).boundingBox())!
  for (const [region, names, axis] of [
    [rail(page), ['CRM', 'Задачи', 'Календарь', 'Обновления', 'Справка', 'Корзина', 'Настройки'], 'y'],
    [header(page), ['Центр коммуникаций', 'Центр уведомлений', 'Меню пользователя'], 'x'],
  ] as const) {
    let previous = -1
    for (const [index, name] of names.entries()) {
      const action = button(region, name)
      await expect(action).toBeVisible()
      const box = (await action.boundingBox())!
      expect(box.width).toBe(box.height)
      if (axis === 'y') {
        const offset = index < 3 ? index * 64 : bar.height - (names.length - index) * 64
        expect(box).toMatchObject({ x: bar.x, y: bar.y + offset, width: 64 })
        await expect(action).toHaveCSS('border-radius', '0px')
      } else {
        expect(box.width).toBe(32)
      }
      expect(box[axis]).toBeGreaterThan(previous)
      previous = box[axis]
    }
  }

  await button(header(page), 'Меню пользователя').click()
  const profile = page.getByRole('dialog', { name: 'Меню пользователя' })
  await expect(profile.getByRole('radio', { name: 'Русский' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(profile).toBeHidden()

  await button(menu(page), 'Контакты').click()
  await expect(header(page)).toContainText('Контакты')
  await button(rail(page), 'Задачи').hover()
  await expect(page.getByRole('tooltip')).toHaveText('Задачи')
  await button(rail(page), 'Задачи').click()
  await expect(header(page)).toContainText('Задачи')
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
  await expect(header(page)).toHaveCSS('height', '48px')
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

test('search previews five matches per group and opens the complete filtered set for each scope', async ({ page }) => {
  const list = page.getByRole('listbox')
  const rows = page.getByRole('table').locator('tbody tr')
  for (const scope of ['Сделки', 'Другие объекты']) {
    await search(page).click()
    await search(page).fill('студия')
    const groups = list.getByRole('group')
    await expect(groups).toHaveCount(2)
    for (const [index, title] of ['Сделки', 'Другие объекты'].entries()) {
      const group = groups.nth(index)
      await expect(group).toHaveAccessibleName(title)
      await expect(group.locator('[data-search-record]')).toHaveCount(5)
      await expect(group.getByRole('option', { name: /Все результаты/ })).toHaveCount(1)
    }
    await list.getByRole('group', { name: scope }).getByRole('option', { name: /Все результаты/ }).click()
    await expect(list).toBeHidden()
    if (scope === 'Сделки') {
      await expect(rows).toHaveCount(6)
      await expect(rows.last()).toContainText(records.deal6)
      await button(menu(page), 'Сделки').click()
    } else {
      await expect(rows.filter({ hasText: records.contact6 }).first()).toBeVisible()
      await expect(rows.filter({ hasText: records.deal1 })).toHaveCount(0)
    }
  }
})

test('compact menu search supports keyboard selection and the breadcrumb returns to the object', async ({ page }) => {
  await button(menu(page), 'Свернуть меню').click()
  await expect(menu(page)).toHaveCSS('width', '48px')
  const trigger = menu(page).locator('button[aria-label="Поиск"]')
  await trigger.click()
  await expect(search(page)).toBeFocused()
  await search(page).fill('zzz-no-match')
  await expect(page.getByText(records.empty).first()).toBeVisible()
  await search(page).press('Escape')
  await expect(search(page)).toHaveCount(0)
  await trigger.click()
  await search(page).fill('запись девять песен')
  await expect(page.getByRole('option').filter({ hasText: records.deal1 })).toBeVisible()
  await search(page).press('Enter')
  await expect(header(page).getByRole('heading', { level: 1 })).toHaveText(records.deal1)
  await header(page).getByRole('link', { name: 'Сделки' }).click()
  await expect(page.getByRole('table').getByRole('button', { name: records.deal1 })).toBeVisible()
  await expect(header(page)).not.toContainText(records.deal1)
})

test('the table reaches the header and both edges until its own gutter changes', async ({ page }) => {
  const table = page.getByRole('table')
  const top = (await header(page).boundingBox())!
  const flush = { x: top.x, y: top.y + top.height, width: top.width }
  const expectHeaderPadding = async (padding: string) => {
    await expect(header(page)).toHaveCSS('padding-left', padding)
    await expect(header(page)).toHaveCSS('padding-right', padding)
    await expect(header(page)).toHaveCSS('height', '48px')
  }
  await expectHeaderPadding('10px')
  await expect(header(page)).toHaveCSS('border-bottom-width', '1px')
  await expect(table).toHaveCSS('border-top-width', '0px')
  await expect.poll(() => table.boundingBox()).toMatchObject(flush)

  await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
  const panel = page.getByRole('complementary', { name: 'Настройки макета' })
  await panel.getByRole('slider', { name: 'Боковые отступы шапки' }).press('ArrowRight')
  await expectHeaderPadding('11px')
  await expect.poll(() => table.boundingBox()).toMatchObject(flush)

  await panel.getByRole('slider', { name: 'Отступы рабочей области' }).press('ArrowRight')
  await expect.poll(() => table.boundingBox()).toMatchObject({
    x: flush.x + 1, y: flush.y + 1, width: flush.width - 2,
  })
  await expectHeaderPadding('11px')
  await expect(table).toHaveCSS('border-top-width', '1px')
})

test('floating settings preserve layout, synchronize the logo and toggle updates and theme', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const layout = await header(page).boundingBox()
  const background = await rail(page).evaluate(node => getComputedStyle(node).backgroundColor)
  const menuBackground = await menu(page).evaluate(node => getComputedStyle(node).backgroundColor)
  await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
  await expect.poll(() => header(page).boundingBox()).toEqual(layout)
  const panel = page.getByRole('complementary', { name: 'Настройки макета' })
  await panel.getByRole('slider', { name: 'Ширина панели разделов' }).press('End')
  await expect(rail(page)).toHaveCSS('width', '128px')
  await expect(button(rail(page), 'CRM')).toHaveCSS('width', '128px')
  await expect(button(rail(page), 'CRM')).toHaveCSS('height', '128px')
  await expect(page.locator('[data-shell=logo]')).toHaveCSS('height', '128px')
  await panel.getByRole('switch', { name: 'Есть обновления' }).click()
  await expect(button(rail(page), 'Обновления')).toHaveCount(0)
  await panel.getByRole('radio', { name: 'Тёмная тема' }).click()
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
      header: 48, headerButton: 32, headerIcon: 18, headerGutter: 10,
      searchWidth: 440, searchMaxHeight: 600, popupWidth: 320, gutter: 0, border: 1,
    },
    colors: {
      light: {
        railBg: { palette: 'slate', shade: '950' },
        railHover: { palette: 'slate', shade: '900' }, railActive: { palette: 'slate', shade: '800' },
        menuBg: { palette: 'slate', shade: 'white' }, headerBg: { palette: 'slate', shade: '50' },
      },
      dark: {
        railBg: { palette: 'slate', shade: '950' },
        railHover: { palette: 'slate', shade: '800' }, railActive: { palette: 'slate', shade: '900' },
        menuBg: { palette: 'slate', shade: '900' }, headerBg: { palette: 'slate', shade: '950' },
      },
    },
    updates: true,
  })
})

test('palette roles preserve each shade, direct colors and the other theme across previews', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const panel = page.getByRole('complementary', { name: 'Настройки макета' })
  const title = header(page).getByRole('heading', { level: 1 })
  const logo = page.locator('[data-shell=logo] span').first()
  const color = (node: Locator) => node.evaluate(el => getComputedStyle(el).color)
  const background = (node: Locator) => node.evaluate(el => getComputedStyle(el).backgroundColor)
  const choose = (role: string, name: string) => panel.getByRole('radiogroup', { name: role })
    .getByRole('radio', { name, exact: true }).click()
  const group = (name: string) => panel.getByRole('tab', { name, exact: true }).click()
  const assign = (name: string, target: string) =>
    panel.getByRole('combobox', { name: name + ' · Источник цвета' }).selectOption(target)
  const railBackground = await background(rail(page))
  const original = await color(title)
  const originalLogo = await color(logo)

  await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
  await group('Цвета')
  await expect(panel.getByRole('radiogroup', { name: 'Neutral' }).getByRole('radio')).toHaveCount(9)
  await choose('Neutral', 'stone')
  await expect(rail(page)).toHaveCSS('background-color', railBackground)
  await choose('Primary', 'teal')
  await expect(title).not.toHaveCSS('color', original)
  await expect(logo).not.toHaveCSS('color', originalLogo)
  const logoColor = await color(logo)
  const primaryColor = await color(title)
  expect(primaryColor).not.toBe(logoColor)

  await group('Шапка')
  await assign('Текущая страница', 'role.secondary')
  await button(panel, 'Текущая страница · slate-600').click()
  await choose('Secondary', 'violet')
  await expect(title).toHaveCSS('color', await background(button(panel, 'Текущая страница · violet-600')))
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
        crumb: { role: 'secondary', palette: 'violet', shade: '600' },
        logo: { palette: 'teal', shade: '600' },
        railBg: { palette: 'slate', shade: '950' },
      },
      dark: { crumb: { role: 'primary', palette: 'blue', shade: '500' } },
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
  await expect(title).toHaveCSS('color', original)
  await expect(logo).toHaveCSS('color', originalLogo)
})

test('the compact menu and header keep equal dimensions on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 })
  await expect(menu(page)).toHaveCSS('width', '48px')
  await expect(header(page)).toHaveCSS('height', '48px')
  await expect.poll(() => page.getByRole('table').boundingBox()).toMatchObject({ x: 112, y: 48 })
})

test('small windows keep a readable title and all header controls with the largest panel dimensions', async ({ page }) => {
  await page.getByRole('button', { name: 'Открыть настройки макета' }).click()
  const panel = page.getByRole('complementary', { name: 'Настройки макета' })
  for (const name of ['Ширина панели разделов', 'Ширина свёрнутого меню', 'Высота верхней панели', 'Кнопки верхней панели']) {
    await panel.getByRole('slider', { name, exact: true }).press('End')
  }
  await page.keyboard.press('Escape')
  const title = header(page).getByRole('heading', { level: 1 })
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 690 })
    await expect(menu(page)).toHaveCSS('width', '84px')
    await expect(header(page)).toHaveCSS('height', '128px')
    expect(await title.evaluate(node => node.clientWidth >= node.scrollWidth && node.clientWidth > 0)).toBe(true)
    for (const action of await header(page).getByRole('button').all()) {
      const box = (await action.boundingBox())!
      expect(box.width).toBe(box.height)
      expect(box.x + box.width).toBeLessThanOrEqual(width)
    }
  }
  await button(page.getByRole('table'), records.deal1).click()
  await expect(title).toHaveText(records.deal1)
  const back = header(page).getByRole('link', { name: 'Сделки' })
  expect((await back.boundingBox())!.width).toBeGreaterThanOrEqual(16)
  await back.click()
  await expect(title).toHaveText('Сделки')
})

test('calendar sources filter records and keep the same checks in the compact menu', async ({ page }) => {
  await button(rail(page), 'Календарь').click()
  const source = menu(page).getByRole('checkbox', { name: 'Мои задачи', exact: true })
  const event = page.getByRole('table').getByRole('button', { name: records.event1 })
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
  await button(header(page), 'Меню пользователя').click()
  await page.getByRole('radio', { name: 'English' }).click()
  await page.keyboard.press('Escape')
  await expect(header(page).getByRole('heading', { level: 1 })).toHaveText(english.contact3)
  await header(page).getByRole('link', { name: 'Contacts' }).click()
  await expect(button(page.getByRole('table'), english.contact3)).toBeVisible()
  await button(header(page), 'Notification center').click()
  await expect(page.getByText('No new notifications', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await button(header(page), 'Communication center').click()
  await expect(page.getByText('No unread messages', { exact: true })).toBeVisible()
})
