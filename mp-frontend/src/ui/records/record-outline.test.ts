import { expect, it } from 'vitest'
import { recordOutline } from './record-outline'

it('rejects a forbidden source kind before previewing placement in a folder', () => {
  const tree = recordOutline(['folder', 'section', 'link'], key => key, {
    parentId: () => undefined, canAccept: (parent, source) => parent === 'folder' && source === 'link',
  })
  const folder = tree.nodes.get('folder')!
  expect(tree.inside(tree.nodes.get('section')!, folder)).toBeUndefined()
  expect(tree.inside(tree.nodes.get('link')!, folder)?.parent).toBe(folder)
})

it('uses the third facing the gap and restarts nesting on a displaced row', () => {
  const tree = recordOutline(['a', 'b'], id => id, { parentId: () => undefined })
  const a = tree.nodes.get('a')!
  const b = tree.nodes.get('b')!
  const bounds = { top: 60, height: 60 }
  const enter = tree.hoverRow(a, b, bounds, 60, 0, {})
  expect(enter.candidate?.node).toBe(b)
  expect(enter.slot?.index).toBe(0)
  const crossed = tree.hoverRow(a, b, bounds, 80, 0, enter)
  expect(crossed.slot?.index).toBe(1)
  expect(crossed.candidate).toBe(enter.candidate)
  const gap = tree.hoverRow(a, a, bounds, 119, 60, crossed)
  expect(gap.slot).toBe(crossed.slot)
  expect(gap.candidate).toBeUndefined()
  const moved = { top: 0, height: 60 }
  const returning = tree.hoverRow(a, b, moved, 41, 60, crossed)
  expect(returning.slot?.index).toBe(1)
  expect(returning.candidate?.node).toBe(b)
  expect(returning.candidate).not.toBe(enter.candidate)
  expect(tree.hoverRow(a, b, moved, 40, 60, crossed).slot?.index).toBe(0)
  expect(tree.hoverRow(a, b, moved, 60, 60, crossed).candidate).toBeUndefined()
})

it('checks maximum depth against even the filtered-out descendants and rejects cycles and locked parents', () => {
  const rows = ['album', 'mix', 'master', 'podcast', 'guest', 'done', 'locked']
  const parents: Record<string, string> = { mix: 'album', master: 'mix', guest: 'podcast' }
  const tree = recordOutline(rows.filter(id => id !== 'master'), id => id, {
    allRecords: rows, parentId: id => parents[id], maxDepth: 3,
    canAccept: id => id !== 'done', canMove: id => id !== 'locked',
  })
  const node = (id: string) => tree.nodes.get(id)!
  expect(tree.inside(node('album'), node('podcast'))?.parent).toBe(node('podcast'))
  expect(tree.inside(node('album'), node('guest'))).toBeUndefined()
  expect(tree.inside(node('album'), node('album'))).toBeUndefined()
  expect(tree.inside(node('album'), node('mix'))).toBeUndefined()
  expect(tree.beside(node('album'), node('mix'), true)).toBeUndefined()
  expect(tree.inside(node('guest'), node('done'))).toBeUndefined()
  expect(tree.beside(node('locked'), node('album'), false)).toBeUndefined()
  expect(tree.beside(node('guest'), node('done'), false)?.parent).toBeUndefined()
})

it('groups before nesting while cycle and depth checks still follow the original parents', () => {
  const rows = ['leaf', 'project', 'mix', 'master', 'stage']
  const parents: Record<string, string> = { mix: 'project', master: 'mix', leaf: 'master' }
  const hierarchy = {
    allRecords: rows, parentId: (id: string) => parents[id], maxDepth: 3,
  }
  const grouped = recordOutline(rows, id => id, hierarchy, id => id === 'mix' ? 'closed' : 'active')
  const node = (id: string) => grouped.nodes.get(id)!
  expect(grouped.siblings(undefined, 'active').map(item => item.id)).toEqual(['project', 'master', 'stage'])
  expect(grouped.siblings(undefined, 'closed')).toEqual([node('mix')])
  expect(grouped.parentOf(node('master'))).toBeUndefined()
  expect(grouped.parentOf(node('leaf'))).toBe(node('master'))
  expect(grouped.inBranch(node('master'), node('leaf'))).toBe(true)
  expect(grouped.inBranch(node('project'), node('master'))).toBe(false)
  expect(grouped.remainingRoots(node('master')).map(item => item.id)).toEqual(['leaf', 'project', 'stage'])
  expect(grouped.inside(node('project'), node('leaf'))).toBeUndefined()
  expect(grouped.inside(node('stage'), node('leaf'))).toBeUndefined()
  expect(grouped.beside(node('mix'), node('stage'), false)).toMatchObject({ group: 'active', index: 2 })
  const ungrouped = recordOutline(rows, id => id, hierarchy)
  expect(ungrouped.parentOf(ungrouped.nodes.get('master')!)?.id).toBe('mix')
})
