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
