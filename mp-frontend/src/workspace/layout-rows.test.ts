import { expect, it } from 'vitest'
import { blank, canDropInRow, dropInRow, eligible, hasMainBlock, normalizeLinearBlocks, rowWidths, swapFields } from './card-layout-model'
import { appendField, cleanRows, maximumWidth, prepareLayout, resizeRow, tiles } from './layout-rows'
import { layoutFields, parseLayout, type Layout, type Schema } from './schema'

const field = { type: 'short_text', create: true, update: true, multiple: false, attributes: [] }
const schema: Schema = { object: 'Album', revision: 'r1', maxHops: 2, fields: { artist: field, title: field, label: field } }
const described: Schema = { ...schema, descriptionField: 'description', fields: {
  ...schema.fields, description: { ...field, type: 'rich_text' },
} }

it('keeps the fixed description out of field pickers and materializes its position only on a drop below it', () => {
  const layout: Layout = [{ title: 'Details', groups: [{ ...tiles(0), rows: [['artist', 'label']] }] }]
  const from = { tab: 0, group: 0, field: 'artist' }
  const to = { tab: 0, group: -1 }
  expect(eligible(described, blank(0), 'description')).toBe(false)
  expect(eligible(described, tiles(0), 'description')).toBe(false)
  const above = appendField(layout, from, { ...to, descriptionSide: 'before' }, described, false, true)!
  expect(above[0].groups[0].rows).toEqual([['artist']])
  const below = appendField(layout, from, { ...to, descriptionSide: 'after' }, described, false, true)!
  expect(below[0].groups[0].rows).toEqual([['description'], ['artist']])
  expect(parseLayout(below, layoutFields(below), described)).toEqual(below)
  expect(layout[0].groups[0].rows).toEqual([['artist', 'label']])
})

it('moves linear fields in both directions across a fixed editor without displacing it', () => {
  const layout: Layout = [{ title: '', groups: [{ ...blank(0), rows: [['artist'], ['title'], ['label']] }] }]
  const main = { tab: 0, group: 0 }
  const source = { ...main, field: 'artist' }
  const split = appendField(layout, source, { ...main, descriptionSide: 'after' }, described, true, true)!
  expect(split[0].groups[0].rows).toEqual([['title'], ['label'], ['description'], ['artist']])
  const insert = appendField(split, { ...main, field: 'title' }, { ...source, row: 3 }, described, true, true)!
  expect(insert[0].groups[0].rows).toEqual([['label'], ['description'], ['title'], ['artist']])
  const back = appendField(insert, source, { ...main, descriptionSide: 'before' }, described, true, true)!
  expect(back[0].groups[0].rows).toEqual([['label'], ['artist'], ['description'], ['title']])
  const top = appendField(back, { ...main, field: 'label' }, { ...main, descriptionSide: 'before' }, described, true, true)!
  expect(top[0].groups[0].rows).toEqual([['artist'], ['label'], ['description'], ['title']])
  expect(appendField(top, { ...main, field: 'description' }, source, described, true, true)).toBeUndefined()
})

it('distributes automatic and oversized tiles over the same compact and expanded grids', () => {
  const group = { ...tiles(0), settings: { artist: { units: 2 }, label: { units: 7 } } }
  expect(rowWidths(group, ['artist'], 4)).toEqual([2])
  expect(rowWidths(group, ['artist', 'title'], 4)).toEqual([2, 2])
  expect(rowWidths(group, ['title', 'label'], 4)).toEqual([1, 3])
  expect(rowWidths(group, ['artist', 'title', 'label'], 8)).toEqual([2, 1, 5])
  expect(rowWidths(tiles(0), ['artist', 'title', 'label'], 8)).toEqual([3, 3, 2])
})

it('moves a shared boundary both ways and keeps a free edge on the last tile', () => {
  const initial = [2, 2]
  expect(maximumWidth(initial, 0, 4)).toBe(3)
  expect(resizeRow(initial, 0, 4, 4)).toEqual([3, 1])
  expect(resizeRow([3, 1], 0, 2, 4)).toEqual(initial)
  expect(resizeRow(initial, 0, 1, 4)).toEqual([1, 3])
  expect(resizeRow(initial, 1, 1, 4)).toEqual([2, 1])
  expect(resizeRow(initial, 1, 3, 4)).toEqual(initial)
  expect(resizeRow([2, 2, 2, 2], 1, 6, 8)).toEqual([2, 4, 1, 1])
  expect(resizeRow([2, 2, 2], 0, 4, 8)).toEqual([4, 1, 1])
  expect(initial).toEqual([2, 2])
})

it('reserves the unoccupied part of an expanded row for its outer edge', () => {
  const initial = [2, 2]
  expect(maximumWidth(initial, 0, 8)).toBe(3)
  expect(maximumWidth(initial, 1, 8)).toBe(6)
  const right = resizeRow(initial, 0, 3, 8)
  expect(right).toEqual([3, 1])
  expect(resizeRow(right, 0, 2, 8)).toEqual(initial)
  const left = resizeRow(initial, 0, 1, 8)
  expect(left).toEqual([1, 3])
  expect(resizeRow(left, 0, 2, 8)).toEqual(initial)
  expect(resizeRow(initial, 1, 8, 8)).toEqual([2, 6])
})

it('keeps widths in place when swapping tiles but moves the captions', () => {
  const layout: Layout = [{ title: 'Details', groups: [{
    ...tiles(0), rows: [['artist', 'label']], settings: { artist: { units: 3, title: 'Author' }, label: { units: 1 } },
  }] }]
  const next = swapFields(layout, { tab: 0, group: 0, field: 'label' }, { tab: 0, group: 0, field: 'artist' }, schema)!
  expect(next[0].groups[0].settings).toEqual({ label: { units: 3 }, artist: { units: 1, title: 'Author' } })
  expect(next[0].groups[0].rows).toEqual([['label', 'artist']])
})

it('returns a tile to the space left by its removal without retaining a blank group', () => {
  const layout: Layout = [{ title: 'Details', groups: [
    { ...tiles(0), rows: [['artist', 'label']], settings: { label: { title: 'Studio' } } },
  ] }]
  const target = { tab: 0, group: 0, row: 0 }
  const split = appendField(layout, { ...target, field: 'label' }, target, schema, false, false, 8)!
  expect(split[0].groups.map(group => group.rows)).toEqual([[['artist']], [['label']]])
  expect(rowWidths(split[0].groups[0], ['artist'], 8)).toEqual([4])
  const restored = dropInRow(split, { ...target, group: 1, field: 'label' }, target, schema, 4, 8)!
  cleanRows(restored[0], false)
  expect(restored[0].groups).toHaveLength(1)
  expect(restored[0].groups[0].rows).toEqual([['artist', 'label']])
  expect(restored[0].groups[0].settings?.label).toEqual({ title: 'Studio', units: 4 })
  expect(layout[0].groups[0].settings?.artist).toBeUndefined()
})

it('removes a preceding empty source row without shifting the destination in the same widget', () => {
  const layout: Layout = [{ title: 'Details', groups: [{
    ...blank(0), rows: [['artist'], ['label'], ['title']], settings: { label: { units: 2 } },
  }] }]
  const next = dropInRow(layout, { tab: 0, group: 0, field: 'artist' }, { tab: 0, group: 0, row: 1 }, schema, 2)!
  expect(next[0].groups[0].rows).toEqual([['label', 'artist'], ['title']])
})

it('discards obsolete empty tile groups but preserves the pinned block and an empty section', () => {
  const layout: Layout = [{ title: 'Details', sections: ['', 'More'].map(title => ({ title, columns: 1 })),
    groups: [blank(0), tiles(0), { ...tiles(0), rows: [[], ['artist'], [], ['label']] }, tiles(1), tiles(1)] }]
  const clean = prepareLayout(layout, true)
  expect(clean[0].groups.map(group => group.rows)).toEqual([[], [['artist']], [['label']], []])
  expect(clean[0].groups.at(-1)?.section).toBe(1)
})

it('creates a virtual main block on drop while preserving an originally unnamed section', () => {
  const layout: Layout = [{ title: 'Details', groups: [{
    ...tiles(0), rows: [['artist', 'label']], settings: { artist: { title: 'Author', units: 2 } },
  }] }]
  const src = { tab: 0, group: 0, field: 'artist' }
  const target = { tab: 0, group: -1, row: 0 }
  const next = appendField(layout, src, target, schema, false, true)!
  expect(hasMainBlock(next)).toBe(true)
  expect(next[0].groups[0].rows).toEqual([['artist']])
  expect(next[0].groups[0].settings?.artist).toEqual({ title: 'Author' })
  expect(next[0].groups[1]).toMatchObject({ section: 1, rows: [['label']] })
  expect(hasMainBlock(layout)).toBe(false)
  expect(layout[0].groups[0].rows).toEqual([['artist', 'label']])
})

it('moves from a different tab into the main block, then back into the available tile space', () => {
  const layout: Layout = [
    { title: '', groups: [{ ...blank(0), rows: [['artist']] }] },
    { title: 'Other', groups: [{ ...tiles(0), rows: [['label', 'title']] }] },
  ]
  const first = { tab: 0, group: 0, row: 0 }
  const other = { tab: 1, group: 0, row: 0 }
  const moved = appendField(layout, { ...other, field: 'title' }, first, schema, true, true)!
  expect(moved[0].groups[0].rows).toEqual([['title'], ['artist']])
  expect(moved[1].groups[0].rows).toEqual([['label']])
  const restored = dropInRow(moved, { ...first, field: 'title' }, other, schema, 2)!
  expect(restored[0].groups[0].rows).toEqual([['artist']])
  expect(restored[1].groups[0].rows).toEqual([['label', 'title']])
  expect(appendField(layout, { ...other, field: 'artist' }, first, schema, true, true)).toBeUndefined()
})

it.each(['many', 'parents'] as const)('inserts a %s collection as tags in a linear widget while retaining table settings', relation => {
  const model: Schema = { ...schema, fields: {
    ...schema.fields, people: { ...field, type: relation === 'many' ? 'relation_many' : 'parents', relation, multiple: true, targets: ['Person'] },
  } }
  const options = { title: 'Cast', allowAdd: false, tables: { Person: { columns: ['name'] } } }
  const layout: Layout = [{ title: 'Details', groups: [
    { ...tiles(0), rows: [['people', 'title']], settings: { people: { ...options, units: 2, relationView: 'rows' } } },
    { ...blank(0), linearBlock: true, title: 'Linear', rows: [['label']] },
  ] }]
  const next = appendField(layout, { tab: 0, group: 0, field: 'people' }, { tab: 0, group: 1, row: 0 }, model, false, true)!
  normalizeLinearBlocks(next, false, model)
  expect(next[0].groups.map(group => group.rows)).toEqual([[['title']], [['people'], ['label']]])
  expect(next[0].groups[1].settings?.people).toEqual({ ...options, relationView: 'tags' })
  expect(parseLayout(next, layoutFields(next), model)).toBeDefined()
  expect(layout[0].groups[0].settings?.people).toMatchObject({ units: 2, relationView: 'rows' })
})

it('lets a former table shown as tags move without promoting its first tile to the main block', () => {
  const layout: Layout = [{ title: '', sections: [{ title: '', columns: 1 }], groups: [
    { ...blank(0, 'relations'), hideTitle: true, rows: [['artist']], settings: { artist: { relationView: 'tags' } } },
  ] }]
  const next = prepareLayout(layout, false)
  expect(hasMainBlock(next)).toBe(false)
  expect(next[0].groups[0]).toMatchObject({ widget: 'fields', style: 'tile', settings: { artist: { relationView: 'tags' } } })
  expect(appendField(next, { tab: 0, group: 0, field: 'artist' }, { tab: 0, group: -1 }, schema, false, true)
    ?.[0].groups[0].rows).toEqual([['artist']])
  expect(layout[0].groups[0].widget).toBe('relations')
})

it('inserts a linear field without swapping, rejects stale destinations and leaves relation tables alone', () => {
  const layout: Layout = [{ title: 'Details', groups: [
    { ...blank(0), linearBlock: true, rows: [['artist'], ['label']] },
    { ...blank(0, 'relations'), hideTitle: true, rows: [['title']], settings: { title: { relationView: 'table' } } },
  ] }]
  const src = { tab: 0, group: 0, field: 'artist' }
  const target = { tab: 0, group: 0, row: 1 }
  const moved = appendField(layout, src, target, schema, false, true)!
  expect(moved[0].groups[0].rows).toEqual([['label'], ['artist']])
  expect(canDropInRow(layout, src, target, schema)).toBe(false)
  expect(canDropInRow(layout, src, { ...target, group: 3 }, schema)).toBe(false)
  expect(canDropInRow(layout, src, { ...target, row: 3 }, schema)).toBe(false)
  expect(appendField(layout, { ...src, group: 1, field: 'title' }, target, schema, false, true)).toBeUndefined()
})
