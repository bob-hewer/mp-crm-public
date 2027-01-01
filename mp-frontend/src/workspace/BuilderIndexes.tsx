import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { FieldHelp } from '../ui/FieldActions'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Alert } from '../ui/feedback/Feedback'
import { Choice, Toggle, useBuilderLabels } from './BuilderFields'
import { caption, setting, type Definition, type ObjectSummary } from './builder-model'

const choices = z.object({ choices: z.string().array().optional() })
const shape = z.object({ properties: z.object({
  fields: z.object({ items: z.object({ properties: z.object({ field: choices }) }) }),
  groups: z.object({ items: z.object({ properties: z.object({ fields: z.object({ items: choices }) }) }) }),
}) })
export const indexes = z.strictObject({
  fields: z.strictObject({
    field: z.string(), unique: z.boolean().optional(), dedup: z.boolean().optional(),
  }).array().nullish(),
  groups: z.strictObject({
    id: z.int().positive().optional(), fields: z.string().array(), unique: z.literal(true), dedup: z.literal(false).optional(),
  }).array().nullish(),
})

function sameSet(a: string[], b: string[]) {
  return a.length === b.length && a.every(key => b.includes(key))
}

export function BuilderIndexes({ dark, item, draft, update }: {
  dark: boolean; item: ObjectSummary; draft: Definition; update: (next: Definition) => void
}) {
  const { action, b } = useBuilderLabels(dark)
  const [field, select] = useState('')
  const [members, choose] = useState<string[]>([])
  const property = setting(item, 'indexes')
  const description = shape.safeParse(property?.declaration?.shape).data?.properties
  const published = indexes.safeParse(property?.value ?? {}).data
  const current = indexes.safeParse(draft.settings?.indexes ?? property?.value ?? {}).data
  if (!description || !published || !current) return <Alert dark={dark} tone="info" title={b('noIndexes')} />
  const singles = current.fields ?? []
  // Portable exports remove installation-local IDs. Reattach them before
  // editing so changing the members of an existing group keeps its identity.
  const groups = (current.groups ?? []).map(group => {
    const id = group.id ?? published.groups?.find(old => sameSet(old.fields, group.fields))?.id
    return id ? { ...group, id } : group
  })
  const singleChoices = description.fields.items.properties.field.choices ?? []
  const groupChoices = description.groups.items.properties.fields.items.choices ?? []
  if (singles.some(index => !singleChoices.includes(index.field)) ||
    groups.some(group => group.fields.some(name => !groupChoices.includes(name)))) {
    return <Alert dark={dark} tone="info" title={b('noIndexes')} />
  }
  const available = singleChoices.filter(name => !singles.some(index => index.field === name))
  const labels = Object.fromEntries(item.fields?.map(f => [f.key, caption(f) === f.key ? f.key : caption(f) + ' · ' + f.key]) ?? [])
  const save = (fields: typeof singles, next: typeof groups) =>
    update({ ...draft, settings: { ...draft.settings, indexes: { fields, groups: next } } })
  const invalid = (values: string[], at?: number) => values.length < 2 || values.length > 8 ||
    groups.some((group, i) => i !== at && sameSet(group.fields, values))
  return <section className="grid gap-3">
    <div className="flex items-center gap-1">
      <h2 className="font-semibold">{b('indexes')}</h2>
      <FieldHelp description={b('indexHint')} focusable />
    </div>
    {singles.map((index, i) => <div key={index.field} className="grid items-end gap-3 sm:grid-cols-[2fr_1fr_1fr_auto]">
      <CrmValue widthUnits="full" fieldType="text" label={b('indexedField')} value={labels[index.field] ?? index.field} framed />
      {(['unique', 'dedup'] as const).map(flag => <Toggle key={flag} dark={dark} label={b(flag)} checked={!!index[flag]}
        change={enabled => save(singles.map((v, j) => i === j ? { ...v, [flag]: enabled } : v), groups)} />)}
      <ButtonControl label={b('removeIndex') + ' · ' + index.field} appearance={{ ...action, tone: 'danger' }} iconOnly leading={<IconTrash />}
        onClick={() => save(singles.filter((_, j) => j !== i), groups)} />
    </div>)}
    {available.length > 0 && <div className="grid items-end gap-2 sm:grid-cols-[1fr_auto]">
      <Choice label={b('indexedField')} dark={dark} items={available} value={field} change={select} display={key => labels[key] ?? key} />
      <ButtonControl label={b('addIndex')} appearance={action} leading={<IconPlus />} disabled={!field}
        onClick={() => { save([...singles, { field }], groups); select('') }} />
    </div>}
    <div className="flex items-center gap-1">
      <h2 className="font-semibold">{b('groups')}</h2>
      <FieldHelp description={b('groupHint')} focusable />
    </div>
    {[...groups, ...(groups.length < 8 && groupChoices.length > 1 ? [undefined] : [])].map((group, i) => {
      const values = group?.fields ?? members
      return <div key={group?.id ?? i} className="grid items-end gap-2 sm:grid-cols-[1fr_auto]">
        <CrmField standalone dark={dark} widthUnits="full" fieldType="multi_enum"
          label={group ? b('groupFields') + ' · ' + (i + 1) : b('newGroup')}
          issue={(group || values.length > 0) && invalid(values, i) ? b('invalidGroup') : undefined}>
          {control => <MultiChoiceControl {...control} items={groupChoices} itemLabels={labels}
            value={values} emptyLabel={b('groupFields')} removeLabel={b('remove')}
            onValueChange={next => group
              ? save(singles, groups.map((v, j) => i === j ? { ...v, fields: next } : v))
              : choose(next)} />}
        </CrmField>
        {group ? <ButtonControl label={b('removeIndex') + ' · ' + (i + 1)} appearance={{ ...action, tone: 'danger' }}
          leading={<IconTrash />} iconOnly onClick={() => save(singles, groups.filter((_, j) => i !== j))} /> :
          <ButtonControl label={b('addGroup')} appearance={action} leading={<IconPlus />} disabled={invalid(members)}
            onClick={() => { save(singles, [...groups, { fields: members, unique: true }]); choose([]) }} />}
      </div>
    })}
  </section>
}
