import { expect, type Locator } from '@playwright/test'

export async function expectBoardFit(container: Locator) {
  const board = container.getByRole('region', { name: 'Kanban', exact: true })
  await expect(board).toBeVisible()
  await expect(board).toBeInViewport({ ratio: 1 })
  const frame = (await container.boundingBox())!
  const area = (await board.boundingBox())!
  const side = area.x - frame.x
  expect(frame.width - area.width - side).toBeCloseTo(side, 0)
  expect(frame.y + frame.height - area.y - area.height).toBeCloseTo(side, 0)
  const lanes = await board.getByRole('region').evaluateAll(nodes =>
    nodes.map(node => [node.getBoundingClientRect().top, node.getBoundingClientRect().height]))
  expect(lanes.length).toBeGreaterThan(1)
  for (const dimensions of lanes) expect(dimensions).toEqual([area.y, area.height])
  expect(await container.evaluate(node => node.scrollHeight - node.clientHeight)).toBe(0)
  expect(await board.evaluate(node => node.scrollHeight - node.clientHeight)).toBe(0)
}
