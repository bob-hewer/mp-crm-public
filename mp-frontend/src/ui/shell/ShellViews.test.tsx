import { expect, it, vi } from 'vitest'
import { viewTabLayout } from '../SortableViewTab'

it('keeps hidden positions unless a move crosses the selected fifth slot', () => {
  const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(value => ({ value, name: value }))
  const reorder = vi.fn()
  const props = { items, active: 'g', reorder, select: vi.fn() }
  const layout = viewTabLayout({ ...props, overflowLabel: 'Other views' })
  expect(layout.visible.map(item => item.value)).toEqual(['a', 'b', 'c', 'd', 'g'])
  expect(layout.overflow?.items.map(item => item.id)).toEqual(['e', 'f'])
  layout.moveTab('g', 5)
  expect(reorder).not.toHaveBeenCalled()
  layout.moveTab('b', 0)
  expect(reorder).toHaveBeenLastCalledWith(['b', 'a', 'c', 'd', 'e', 'f', 'g'])
  layout.moveTab('b', 4)
  expect(reorder).toHaveBeenLastCalledWith(['a', 'c', 'd', 'g', 'b', 'e', 'f'])
  expect(viewTabLayout({ ...props, active: 'missing', overflowLabel: 'Other views' }).visible).toHaveLength(4)
  expect(viewTabLayout(props).visible).toEqual(items)
})
