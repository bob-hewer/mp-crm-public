import { expect, it } from 'vitest'
import type { RecordProjection } from './records'
import { readRelation, readRelationMembers, relationBinding } from './relations'

const source = { object: 'Album', id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc' }
const id = '1ab9f7fe-b1a3-4f98-8577-595e578efe31'
const attributes = [{ role: 'id', key: 'who' }, { role: 'name', key: 'caption' }]
const field = relationBinding('owner', { attributes, relation: 'one', update: true, targets: ['User'] })
const fallback = 'Record'

it('resolves a flat reference by role and requires a grant for its logical key', () => {
  const values = { who: id, caption: 'Alex' }
  const link = { canOpen: true }
  expect(field.editable).toBe(true)
  expect(readRelation({ ...source, values, relationAccess: { owner: link } }, field, fallback)).toMatchObject({
    id, canOpen: true, label: 'Alex',
  })
  expect(readRelation({ ...source, values, relationAccess: { who: link } }, field, fallback)).toEqual({ label: 'Alex', canOpen: false })
  expect(readRelation({ ...source, values: { who: id }, relationAccess: { owner: link } }, field, fallback))
    .toMatchObject({ label: fallback, canOpen: true, id })
})

it('keeps withheld, empty and label-only links distinct and does not infer a target type', () => {
  const labelOnly = relationBinding('owner', { attributes: [attributes[1]], relation: 'parent', update: false })
  expect(labelOnly.editable).toBe(false)
  expect(readRelation({ ...source, values: {} }, labelOnly, fallback)).toBeUndefined()
  expect(readRelation({ ...source, values: { caption: null } }, labelOnly, fallback)).toBeNull()
  const restricted = { ...source, values: { caption: 'Sam' }, relationAccess: { owner: { canOpen: false } } }
  expect(readRelation(restricted, labelOnly, fallback)).toEqual({ label: 'Sam', canOpen: false })
  const poly = relationBinding('owner', { attributes: [...attributes, { key: 'kind', role: 'type' }],
    relation: 'parent', targets: ['User'], update: true })
  const access = { owner: { canOpen: true } }
  expect(readRelation({ ...source, values: { who: id }, relationAccess: access }, poly, fallback)?.canOpen).toBe(false)
  expect(readRelation({ ...source, values: { who: id, kind: 'User' }, relationAccess: access }, poly, fallback))
    .toMatchObject({ id, canOpen: true, object: 'User' })
})

it('binds a restricted thumbnail to the source field and keeps open thumbnails independent', () => {
  const avatar = { id: '3ab9f7fe-b1a3-4f98-8577-595e578efe31', width: 80, height: 80 }
  const restricted = { name: 'Sam Silver', canOpen: false, avatar }
  const row: RecordProjection = { ...source, values: { members: [restricted, { ...restricted, id, canOpen: true }] } }
  const members = readRelationMembers(row, 'members', 'many', fallback)
  expect(members?.[0].avatar).toEqual({ initials: 'SS', src: { ...avatar, source: { ...source, field: 'members' } } })
  expect(members?.[1].avatar).toEqual({ initials: 'SS', src: avatar })
})

it('preserves order and evaluates each item independently in a mixed collection with identical names', () => {
  const row: RecordProjection = { ...source, values: { members: [
    { name: 'Alex', canOpen: false },
    { name: 'Alex', canOpen: true, id, parentType: 'User' },
    { name: 'Alex', id },
  ] } }
  expect(readRelationMembers(row, 'members', 'parents', fallback)).toEqual([
    { label: 'Alex', canOpen: false },
    { label: 'Alex', canOpen: true, id, object: 'User' },
    { label: 'Alex', canOpen: false },
  ])
  expect(readRelationMembers(row, 'missing', 'many', fallback)).toBeUndefined()
  expect(readRelationMembers({ ...source, values: { members: [] } }, 'members', 'many', fallback)).toEqual([])
})
