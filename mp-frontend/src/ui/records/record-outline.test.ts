import { expect, it } from 'vitest'
import { recordOutline } from './record-outline'

it('checks maximum depth against even the filtered-out descendants and rejects cycles and locked parents', () => {
  const rows = ['album', 'mix', 'master', 'podcast', 'guest', 'done', 'locked']
  const parents: Record<string, string> = { mix: 'album', master: 'mix', guest: 'podcast' }
  const tree = recordOutline(rows.filter(id => id !== 'master'), id => id, {
    allRecords: rows, parentId: id => parents[id], maxDepth: 3,
    canAccept: id => id !== 'done', canMove: id => id !== 'locked',
    countLabel: '', toggleLabel: () => '', rootLabel: '', expandAllLabel: '', collapseAllLabel: '',
    onParentChange: () => {},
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
    countLabel: '', toggleLabel: () => '', rootLabel: '', expandAllLabel: '', collapseAllLabel: '',
    onParentChange: () => {},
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
