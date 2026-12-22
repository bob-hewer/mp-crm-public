import { expect, test, type Locator, type Page } from '@playwright/test'
import { expectBoardFit } from './board-layout'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'This fixture needs the isolated Vite entry.')

test.use({ viewport: { width: 1024, height: 620 } })

async function setup(page: Page, paged = false) {
  await page.goto('/e2e/board.html' + (paged ? '?pages' : ''))
  const board = page.getByRole('region', { name: 'Kanban' })
  await expect(board).toBeVisible()
  const lane = (name: string) => board.getByRole('region', { name, exact: true })
  return { board, open: lane('Open'), review: lane('Review'), ready: lane('Ready') }
}

test('long Kanban columns mount only nearby cards and scroll independently to the end', async ({ page }) => {
  const { board, open, review } = await setup(page)
  const first = review.getByRole('button', { name: 'Review 1', exact: true })
  const header = open.getByRole('group', { name: 'Open', exact: true })
  const quick = open.getByRole('textbox')
  await expect(first).toBeInViewport()
  await expect(header).toContainText('2000')
  await expectBoardFit(page.locator('main > div'))
  const positions = async () => Promise.all([first.boundingBox(), header.boundingBox(), quick.boundingBox()])
  const start = await positions()
  const cards = board.getByRole('article')
  expect(await cards.count()).toBeLessThan(40)
  await scrollToLast(open, 'Open')
  expect(await positions()).toEqual(start)
  expect(await cards.count()).toBeLessThan(40)
})

async function scrollToLast(lane: Locator, label: string) {
  await lane.getByRole('article').first().hover()
  await lane.page().mouse.wheel(0, 500000)
  await expect(lane.getByRole('button', { name: label + ' 2000' })).toBeInViewport()
}

test('keyboard moves follow offscreen positions in another scrolled column and reach an empty column', async ({ page }) => {
  const { open, review, ready } = await setup(page)
  await scrollToLast(open, 'Open')
  await scrollToLast(review, 'Review')
  await open.getByRole('button', { name: 'Open 2000' }).hover()
  await page.mouse.wheel(0, -400)
  const card = page.getByRole('group', { name: 'Move Open 1994' })
  await expect(card).toBeInViewport({ ratio: 1 })
  await card.press('Space')
  await expect(card).toHaveAttribute('aria-grabbed', 'true')
  await page.keyboard.press('ArrowRight')
  await expect(review.getByRole('button', { name: 'Open 1994' })).toBeInViewport()
  for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowDown')
  for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowUp')
  await expect(card).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Space')
  await expect(card).not.toHaveAttribute('aria-grabbed', 'true')
  await expect(card).toBeFocused()
  await expect(card).toBeInViewport({ ratio: 1 })
  await expect(review.getByRole('article').filter({ hasText: /^(Review 198[01]|Open 1994)/ }))
    .toContainText(['Review 1980', 'Open 1994', 'Review 1981'])
  await card.press('Space')
  await expect(card).toHaveAttribute('aria-grabbed', 'true')
  await page.keyboard.press('ArrowRight')
  await expect(ready.getByRole('button', { name: 'Open 1994' })).toBeInViewport()
  await page.keyboard.press('Space')
  await expect(ready.getByRole('group', { name: 'Ready', exact: true })).toContainText('1')
})

test('a pointer held at the top of a scrolled column reveals more insertion points', async ({ page }) => {
  const { open, review, ready } = await setup(page)
  await scrollToLast(open, 'Open')
  await scrollToLast(review, 'Review')
  const source = open.getByRole('button', { name: 'Open 1999' })
  const start = (await source.boundingBox())!
  const area = (await review.boundingBox())!
  const entry = (await review.getByRole('textbox').boundingBox())!
  const x = area.x + area.width / 2
  await page.mouse.move(start.x + 5, start.y + 5)
  await page.mouse.down()
  await page.mouse.move(x, entry.y + entry.height + 12, { steps: 16 })
  // Auto-scroll can carry this card through the viewport between Playwright's default retries.
  const target = review.getByRole('button', { name: 'Review 1980', exact: true })
  await expect(() => expect(target).toBeInViewport({ ratio: 1, timeout: 100 }))
    .toPass({ intervals: [50], timeout: 5000 })
  await page.mouse.move(x, area.y + area.height / 2)
  const moving = review.getByRole('button', { name: 'Open 1999' })
  await expect(moving).toBeInViewport()
  const names = () => review.getByRole('heading', { level: 3 }).allTextContents()
  const preview = await names()
  const index = preview.indexOf('Open 1999')
  expect(index).toBeGreaterThan(0)
  expect(preview[index + 1]).toMatch(/^Review 19/)
  await page.mouse.up()
  await expect(review.getByRole('group', { name: 'Review', exact: true })).toContainText('2001')
  await expect(review.getByRole('heading', { level: 3 })).toContainText(preview.slice(index - 1, index + 2))
  await expect(open.getByRole('button', { name: 'Open 2000' })).toBeInViewport()
  await moving.dragTo(page.getByText('Empty', { exact: true }), { steps: 16 })
  await expect(ready.getByRole('button', { name: 'Open 1999' })).toBeInViewport()
})

test('a late height measurement keeps the displayed insertion point when the pointer stops', async ({ page }) => {
  const { open, review } = await setup(page)
  const source = open.getByRole('button', { name: 'Open 1', exact: true })
  const target = review.getByRole('button', { name: 'Review 4', exact: true })
  const moving = review.getByRole('group', { name: 'Move Open 1', exact: true })
  await source.hover()
  const box = (await target.boundingBox())!
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, box.y + 3, { steps: 12 })
  await expect(moving).toBeInViewport()
  const headings = review.getByRole('heading', { level: 3 })
  const preview = await headings.allTextContents()
  const slot = preview.indexOf('Open 1')
  expect(slot).toBeGreaterThan(1)
  const neighbors = preview.slice(slot - 1, slot + 2)
  expect(neighbors).toHaveLength(3)
  const before = (await moving.boundingBox())!.y
  // A newly measured card above the pointer can displace the preview without scrolling.
  await review.getByRole('group', { name: 'Move Review 1', exact: true })
    .evaluate(card => { card.style.paddingBottom = '100px' })
  await expect.poll(async () => (await moving.boundingBox())!.y).toBeGreaterThan(before + 90)
  await expect(headings).toContainText(neighbors)
  await page.mouse.up()
  await expect(review.getByRole('group', { name: 'Review', exact: true })).toContainText('2001')
  await expect(headings).toContainText(neighbors)
})

test('an immediate release in another column uses the final pointer coordinates', async ({ page }) => {
  const { open, review, ready } = await setup(page)
  const over = (await review.boundingBox())!
  const end = (await ready.boundingBox())!
  await open.getByRole('button', { name: 'Open 1', exact: true }).hover()
  await page.mouse.down()
  await page.mouse.move(over.x + over.width / 2, over.y + over.height / 2, { steps: 12 })
  await expect(review.getByRole('group', { name: 'Move Open 1', exact: true })).toBeInViewport()
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2)
  await page.mouse.up()
  await expect(ready.getByRole('group', { name: 'Ready', exact: true })).toContainText('1')
  await expect(ready.getByRole('button', { name: 'Open 1', exact: true })).toBeInViewport()
})

async function dragThumb(thumb: Locator, dx: number, dy: number) {
  await expect(thumb).toBeInViewport()
  const box = (await thumb.boundingBox())!
  const mouse = thumb.page().mouse
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await mouse.move(x, y)
  await mouse.down()
  await mouse.move(x + dx, y + dy, { steps: 5 })
  await mouse.up()
}

test('both scroll thumbs work and vertical trackpad input at the boundary stays in its column', async ({ page }) => {
  const { board, open } = await setup(page)
  const heading = open.getByRole('heading', { name: 'Open', exact: true })
  const neighbor = board.getByRole('button', { name: 'Review 1', exact: true })
  const stationary = await neighbor.boundingBox()
  const start = await heading.boundingBox()
  await open.getByRole('article').first().hover()
  await page.mouse.wheel(0, 160)
  await dragThumb(page.locator('[data-scroll-thumb=vertical]'), 0, 510)
  const last = open.getByRole('button', { name: 'Open 2000' })
  await expect(last).toBeInViewport()
  await last.hover()
  await page.mouse.wheel(32, 220)
  await board.getByText('Empty', { exact: true }).hover()
  await page.mouse.wheel(32, 220)
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(last).toBeInViewport()
  expect(await neighbor.boundingBox()).toEqual(stationary)
  expect(await heading.boundingBox()).toEqual(start)
  await page.mouse.wheel(65, 0)
  await dragThumb(page.locator('[data-scroll-thumb=horizontal]'), 180, 0)
  await expect(page.getByRole('region', { name: 'Done' })).toBeInViewport({ ratio: 1 })
  expect(await board.evaluate(element => element.scrollTop)).toBe(0)
})

test('changing card heights and reordering earlier records preserves the reading position', async ({ page }) => {
  const { open } = await setup(page)
  const heading = open.getByRole('heading', { level: 3 })
  await heading.first().hover()
  await page.mouse.wheel(0, 42000)
  await expect(open.getByRole('button', { name: 'Open 1', exact: true })).toHaveCount(0)
  const anchor = () => open.getByRole('article').evaluateAll(cards => {
    const top = cards[0].closest('[data-items]')!.parentElement!.getBoundingClientRect().top
    const first = cards.find(card => card.getBoundingClientRect().bottom > top)!
    return { name: first.querySelector('h3')!.textContent, offset: first.getBoundingClientRect().top - top }
  })
  const before = await anchor()
  await open.getByRole('button', { name: 'Resize' }).click()
  await expect(open.getByText('Additional details').first()).toBeVisible()
  await expect.poll(anchor).toEqual(before)
  await open.getByRole('button', { name: 'Refresh' }).click()
  await expect.poll(anchor).toEqual(before)
})

test('only the column nearing the end of its loaded cards requests a continuation', async ({ page }) => {
  const { open, review } = await setup(page, true)
  const count = open.getByRole('group', { name: 'Open', exact: true })
  await expect(count).toContainText('2000')
  await expect(open.getByText('30 loaded')).toBeInViewport()
  await open.getByRole('article').first().hover()
  await page.mouse.wheel(0, 5000)
  await expect(open.getByText('60 loaded')).toBeInViewport()
  await expect(review.getByText('30 loaded')).toBeInViewport()
  await expect(open.getByRole('button', { name: 'Open 30' })).toBeInViewport()
  await expect(count).toContainText('2000')
})

test('keyboard sorting continues across a page boundary and Escape restores the original card', async ({ page }) => {
  const { open } = await setup(page, true)
  const original = open.getByRole('group', { name: 'Move Open 2', exact: true })
  await original.press('Space')
  await expect(original).toHaveAttribute('aria-grabbed', 'true')
  for (let i = 0; i < 34; i++) await page.keyboard.press('ArrowDown')
  await expect(open.getByText('60 loaded')).toBeInViewport()
  const names = open.getByRole('heading', { level: 3 })
  await expect(names).toContainText([/^Open 36$/, /^Open 2$/, /^Open 37$/])
  await expect(original).toBeInViewport()
  await page.keyboard.press('Escape')
  await expect(original).toBeFocused()
  await expect(original).toBeInViewport()
  await expect(names).toContainText([/^Open 1$/, /^Open 2$/, /^Open 3$/])
})

// The column stays mounted, but a virtualized title can cross the viewport
// between Playwright retries. Check the visible fraction on animation frames.
async function waitForScrollingCard(column: Locator, name: string) {
  await column.page().waitForFunction(({ lane, name }) => {
    const title = [...lane.querySelectorAll('button')].find(button => button.textContent === name)
    if (!title) return false
    return new Promise<boolean>(resolve => {
      const observer = new IntersectionObserver(([entry]) => {
        if (entry.intersectionRatio !== 1) return
        observer.disconnect()
        resolve(true)
      }, { threshold: 1 })
      observer.observe(title)
    })
  }, { lane: await column.elementHandle(), name }, { timeout: 5000 })
}

test('holding a drag at the bottom continues into the next page of the target column', async ({ page }) => {
  const { open, review } = await setup(page, true)
  const source = open.getByRole('button', { name: 'Open 1', exact: true })
  await source.hover()
  const footer = (await review.getByText('30 loaded').boundingBox())!
  const x = footer.x + footer.width / 2
  await page.mouse.down()
  await page.mouse.move(x, footer.y - 6, { steps: 18 })
  await expect(review.getByText('60 loaded')).toBeInViewport()
  await waitForScrollingCard(review, 'Review 36')
  await page.mouse.move(x, footer.y - 160)
  await expect(review.getByRole('button', { name: 'Open 1', exact: true })).toBeInViewport()
  await page.mouse.up()
  await expect(open.getByRole('group', { name: 'Open', exact: true })).toContainText('1999')
  await expect(open.getByText('30 loaded')).toBeInViewport()
  const names = await review.getByRole('heading', { level: 3 }).allTextContents()
  const previous = names[names.indexOf('Open 1') - 1]
  expect(previous).toMatch(/^Review /)
  expect(Number(previous.split(' ')[1])).toBeGreaterThan(30)
})
