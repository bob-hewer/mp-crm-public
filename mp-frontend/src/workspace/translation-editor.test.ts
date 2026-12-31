import { expect, it, vi } from 'vitest'
import { manager } from './builder-model'
import { inventory, publication } from './translation-editor'
import { translateCatalog, translateSchema, recordSchema } from './schema'

vi.mock('../i18n', async importOriginal => ({
  ...await importOriginal<typeof import('../i18n')>(),
  translatedOverride: (locale: string, key: string) => locale === 'en' ?
    new Map([['tasks.stage.open', 'Waiting'], ['tasks.TaskStageLabel', 'Column']]).get(key) : undefined,
}))

it('groups factory options and type captions by owner, retaining shared message IDs and field visibility', () => {
  const source = inventory(manager.parse({
    revision: 'a'.repeat(64), relationTargets: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }],
    objects: [{ key: 'TaskStage', instance: false, open: true, addFields: false, addRelations: false,
      fields: [{ key: 'outcome', open: true, properties: [{ path: '/settings/options', editable: false, value: ['open', 'completed'] }] }] },
    { key: 'Task', instance: false, open: true, addFields: false, addRelations: false,
      fields: [{ key: 'status', open: false }] }],
    optionCatalogs: {},
  }), 'en')
  expect(source.rows).toContainEqual(expect.objectContaining({ category: 'objects', section: 'TaskStage.outcome', key: 'open', id: 'tasks.stage.open' }))
  expect(source.rows).toContainEqual(expect.objectContaining({ section: 'short_text', key: 'about', id: 'builder.about.short_text' }))
  expect(source.rows.some(row => row.section === 'Task.status')).toBe(false)
  expect(publication(source, { 'tasks.stage.open': 'Waiting' }).body.messages).toEqual({ 'tasks.stage.open': 'Waiting' })
})

it('applies a published factory caption and option without replacing the original selection key', () => {
  const data = recordSchema.parse({ object: 'TaskStage', revision: 'r', maxHops: 2, fields: {
    outcome: { type: 'enum', create: true, update: true, multiple: false, attributes: [], settings: { options: ['open'] } },
  } })
  expect(translateSchema(data, 'en').fields.outcome.settings?.options).toMatchObject([{ key: 'open', label: 'Waiting' }])
  expect(data.fields.outcome.settings?.options).toEqual(['open'])
  expect(translateCatalog({ revision: 'r', items: [{ object: 'TaskStage', navigation: true, actions: [] }] }, 'en').items[0].label).toBe('Column')
})

it('exposes type options on User and applies readable captions without changing account types', () => {
  const options = ['user', 'api', 'system']
  const source = inventory(manager.parse({
    revision: 'a'.repeat(64), relationTargets: [], fieldTypes: [], optionCatalogs: {},
    objects: [{ key: 'User', instance: false, open: true, addFields: false, addRelations: false,
      fields: [{ key: 'userType', open: true, properties: [{ path: '/settings/options', editable: false, value: options }] }] }],
  }), 'ru')
  expect(source.rows.filter(row => row.section === 'User.userType').map(row => row.key)).toEqual(options)
  const data = recordSchema.parse({ object: 'User', revision: 'r', maxHops: 2, fields: {
    userType: { type: 'enum', create: false, update: false, multiple: false, attributes: [], settings: { options } },
  } })
  expect(translateSchema(data, 'ru').fields.userType.settings?.options)
    .toMatchObject([{ key: 'user', label: 'Пользователь' }, { key: 'api', label: 'API' }, { key: 'system', label: 'Система' }])
})

it('marks direct and transitive private links on the edited sign-in tiles', () => {
  const source = inventory(manager.parse({
    revision: 'a'.repeat(64), relationTargets: [], fieldTypes: [], objects: [],
  }), 'en')
  const edits = { 'auth.signIn': '{@app.name}', 'app.name': '{@workflows.actions}' }
  expect(publication(source, edits).issues).toEqual({ 'auth.signIn': 'reference', 'app.name': 'reference' })
  expect(publication(source, { 'auth.signIn': '{@app.name}' }).issues).toEqual({})
})
