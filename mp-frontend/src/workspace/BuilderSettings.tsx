import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { ColorIconField } from '../ui/ColorIconField'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { Choice, Description, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import {
  captionTarget, compileFields, fieldCaption, newField, objectValue, primaryCardFields,
  priorityCatalog, scheduleFieldMatches, setting, titleName, translation, withSetting, withTranslation,
  type Definition, type DraftField, type Manager, type NewTitle, type ObjectSummary, type Settings,
} from './builder-model'
import { cardDefaults, cardMode } from './schema'

const cardRows = [
  ['openRecord', 'openCard', 'openRelatedCard'],
  ['createRecordCard', 'createCard', 'createRelatedCard'],
] as const

const schedule = [
  ['scheduleStartField', 'scheduleStart', 'datetime'],
  ['scheduleEndField', 'scheduleEnd', 'datetime'],
  ['scheduleAllDayField', 'scheduleAllDay', 'boolean'],
  ['scheduleDurationField', 'scheduleDuration', 'duration'],
  ['taskDeadlineField', 'scheduleDeadline', 'datetime'],
] as const
export const scheduleFields = schedule.map(([key]) => key)
const columns = 'grid min-w-0 grid-cols-1 items-start gap-2.5 @min-[34rem]:grid-cols-2 @min-[52rem]:grid-cols-3'

type Props = {
  dark: boolean
  admin?: boolean
  item?: ObjectSummary
  draft: Definition
  fields: DraftField[]
  submittedFields?: DraftField[]
  catalogs: Manager['optionCatalogs']
  allowed: Set<string>
  object: string
  name: string
  checked: boolean
  keyIssue?: string
  firstTitle: NewTitle
  titleIssue?: string
  setTitle: (value: NewTitle) => void
  setKey: (value: string) => void
  setName: (value: string) => void
  update: (next: Definition) => void
  addFields: (next: DraftField[]) => void
}

export function BuilderSettings({ dark, admin, item, draft, fields, submittedFields, catalogs, allowed, object, name, checked, keyIssue,
  firstTitle, titleIssue, setTitle, setKey, setName, update, addFields }: Props) {
  const { action, input, b, i18n: { locale } } = useBuilderLabels(dark)
  const settings = draft.settings ?? {}
  const can = (key: string) => !item || setting(item, key)?.editable === true
  const text = (key: string) => typeof settings[key] === 'string' ? settings[key] : ''
  function set(values: Record<string, Settings[string] | undefined>) {
    let next = settings
    for (const [key, value] of Object.entries(values)) next = withSetting(next, key, value)
    update({ ...draft, settings: next })
  }
  const definition = compileFields(draft, name, fields)
  const active = Object.entries(definition.fields).filter(([, field]) => !field.settings?.deleted && !field.settings?.archived)
  const fieldLabel = (key: string) => {
    if (key === '$none') return b('unbound')
    const label = definition.fields[key]?.settings?.label
    const field = item?.fields?.find(field => field.key === key)
    const value = field && item ? fieldCaption(item, field, locale, draft) : typeof label === 'string' ? label : key
    return value !== key ? value + ' · ' + key : key
  }
  const titleSetting = setting(item, 'titleField')
  const title = text('titleField') || String(titleSetting?.value ?? 'name')
  const titles = [
    ...(titleSetting?.declaration?.choices ?? []).filter(key => {
      const settings = draft.fields?.[key]?.settings
      return !settings?.deleted && !settings?.archived
    }),
    ...fields.filter(field => ['short_text', 'long_text', 'email', 'phone'].includes(field.type)).map(field => field.key),
  ]
  const [editedPlural, setEditedPlural] = useState<string>()
  const plural = editedPlural ?? translation(settings, locale).pluralLabel
  const pluralTarget = captionTarget(item, locale, 'pluralLabel')
  const tasks = settings.tasksEnabled === true
  const hasDates = active.some(([, field]) => field.type === 'date' || field.type === 'datetime')
  const calendar = tasks || (settings.calendarEnabled ?? !!settings.scheduleStartField) === true
  const start = definition.fields[text('scheduleStartField')]?.type
  const canCreate = !item || item.addFields
  function cardToggle({ key, type }: typeof primaryCardFields[number]) {
    const pending = fields.find(field => field.key === key)
    const published = item?.fields?.find(field => field.key === key)
    const field = pending ?? draft.fields?.[key]
    const options = field?.settings
    const presentation = objectValue(options?.presentation)
    const active = field?.type === type && !options?.archived && !options?.deleted && !options?.hidden
    // The factory Task projects its fixed fields outside the editable overrides.
    const fixed = !field && item?.key === 'Task' && !!published && !published.open
    const available = canCreate && allowed.has(type)
    if (!active && !fixed && !available) return null
    const canAdd = available && !published && !field && (!!item || firstTitle.key !== key)
    const canChange = active && (pending || published?.open && setting(published, 'presentation')?.editable)
    function toggle(enabled: boolean) {
      if (canAdd && enabled) {
        return addFields([...fields, { ...newField(), type, key, label: b(key), automaticName: key,
          settings: { presentation: { layoutEditor: false } } }])
      }
      if (!field || !canChange) return
      // Only a switch-created addition can be cancelled before publication.
      // Preserve manually configured fields, stored values, rules and grants.
      if (pending?.automaticName === key && !submittedFields?.some(field => field.key === key)) {
        return addFields(fields.filter(field => field !== pending))
      }
      const settings = { ...options, presentation: { ...presentation, create: enabled, compact: enabled, detail: enabled } }
      if (pending) return addFields(fields.map(field => field === pending ? { ...field, settings } : field))
      update({ ...draft, fields: { ...draft.fields, [key]: { ...field, settings } } })
    }
    return <Toggle key={key} dark={dark} label={b(key)} change={toggle} disabled={!canAdd && !canChange}
      checked={fixed || active && (presentation.create !== false || presentation.compact !== false)} />
  }
  function toggleSchedule(task: boolean, enabled: boolean) {
    const patch: Settings = task ? { tasksEnabled: enabled } : { calendarEnabled: enabled }
    if (task) patch.calendarEnabled = true
    if (enabled && !settings.scheduleStartField && canCreate) {
      // New schedule fields are ordinary pending fields. Avoid claiming any
      // existing field by name alone, including archived or hidden members.
      const taken = new Set([...Object.keys(definition.fields), ...item?.fields?.map(field => field.key) ?? []])
      if (!item) taken.add(firstTitle.key)
      const added: DraftField[] = []
      for (const [binding, base, type] of schedule) {
        if (!can(binding) || settings[binding] || !allowed.has(type)) continue
        let key: string = base
        for (let n = 2; taken.has(key); n++) key = base + n
        taken.add(key)
        added.push({ ...newField(), type, key, label: b(binding), automaticName: base,
          settings: type === 'boolean' ? { defaultValue: false } : {} })
        patch[binding] = key
      }
      if (patch.scheduleStartField) addFields([...fields, ...added])
      else for (const binding of scheduleFields) delete patch[binding]
    }
    set(patch)
  }
  const pipeline = objectValue(definition.settings.pipeline)
  const stage = typeof pipeline.field === 'string' ? pipeline.field : undefined
  const priorityId = Object.keys(catalogs).find(id => priorityCatalog(catalogs[id]))
  const priority = active.find(([key, field]) =>
    (key === (text('priorityField') || 'priority')) && key !== stage && key !== pipeline.selector &&
    field.type === 'enum' && priorityId && objectValue(field.settings?.optionSource).catalogId === priorityId)
  function togglePriority(enabled: boolean) {
    if (!enabled) return set({ priorityEnabled: false })
    if (priority) return set({ priorityEnabled: true, priorityField: priority[0] })
    if (!priorityId || !canCreate || !allowed.has('enum')) return
    // An unrelated field named priority can have a different catalog or
    // even be a pipeline. Never retype it or replace its stored selections.
    const taken = new Set([...Object.keys(definition.fields), ...item?.fields?.map(field => field.key) ?? []])
    if (!item) taken.add(firstTitle.key)
    let key = 'priority'
    for (let n = 2; taken.has(key); n++) key = 'priority' + n
    addFields([...fields, { ...newField(), type: 'enum', key, label: b('priorityEnabled'), automaticName: 'priority',
      catalog: priorityId, settings: { defaultValue: 'normal' } }])
    set({ priorityEnabled: true, priorityField: key })
  }
  return <section className="@container grid min-w-0 gap-4">
    <div className={columns}>
      {item ? <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={object} framed /> :
        <TextEntry dark={dark} label={b('key')} value={object} change={setKey} description={b('invalidObject')}
          issue={checked && keyIssue ? b(keyIssue) : undefined} />}
      <TextEntry dark={dark} label={b('singularLabel')} value={name} change={setName}
        disabled={!can('label') || captionTarget(item, locale, 'label') === 'readonly'}
        issue={checked && !name.trim() ? b('missingName') : undefined} />
      <TextEntry dark={dark} label={b('pluralLabel')} value={typeof plural === 'string' ? plural : text('pluralLabel')}
        required={false} disabled={!can('pluralLabel') || pluralTarget === 'readonly'} change={pluralLabel => {
          if (pluralTarget === 'translation') {
            setEditedPlural(pluralLabel)
            update({ ...draft, settings: withTranslation(settings, locale, 'pluralLabel', pluralLabel) })
          } else set({ pluralLabel })
        }} />
    </div>
    <div className={`grid min-w-0 gap-2.5 ${item ? '@min-[34rem]:grid-cols-[3fr_1fr_2fr]' : '@min-[34rem]:grid-cols-[3fr_1fr]'}`}>
      {can('description') && <Description dark={dark} label={b('objectDescription')} value={text('description')}
        change={description => set({ description })} />}
      {(can('color') || can('icon')) && <CrmField dark={dark} standalone widthUnits="full" fieldType="text" label={b('colorIcon')}>
        {control => <div className="flex w-fit">
          <ColorIconField label={control.label} dark={dark} icon={text('icon') || undefined} color={text('color') || undefined}
            onChange={({ color, icon }) => set({ ...(can('color') && { color }), ...(can('icon') && { icon }) })} />
        </div>}
      </CrmField>}
      {item && can('titleField') && <Choice dark={dark} label={b('titleField')} items={titles} value={titles.includes(title) ? title : ''}
        display={fieldLabel} change={titleField => set({ titleField })} />}
    </div>
    {!item && <div className="grid min-w-0 gap-2.5 @min-[34rem]:grid-cols-2">
      <TextEntry dark={dark} label={b('titleKey')} value={firstTitle.key} description={b('invalidField')}
        issue={checked && titleIssue && titleIssue !== 'missingName' ? b(titleIssue) : undefined}
        change={key => setTitle({ ...firstTitle, key })} />
      <TextEntry dark={dark} label={b('titleLabel')} value={titleName(firstTitle, locale)}
        issue={checked && titleIssue === 'missingName' ? b(titleIssue) : undefined}
        change={label => setTitle({ ...firstTitle, label })} />
    </div>}
    <div className={columns}>
      {can('showNavigation') && <Toggle dark={dark} label={b('showNavigation')} checked={settings.showNavigation !== false}
        change={showNavigation => set({ showNavigation })} />}
      {primaryCardFields.map(cardToggle)}
      {admin && ['assigneeEnabled', 'groupEnabled'].map(key => can(key) &&
        <Toggle key={key} dark={dark} label={b(key)} checked={(settings[key] ?? setting(item, key)?.value) === true}
          change={enabled => set({ [key]: enabled })} />)}
      {can('tasksEnabled') && <Toggle dark={dark} label={b('tasksEnabled')} checked={tasks} change={value => toggleSchedule(true, value)} />}
      {can('calendarEnabled') && <Toggle dark={dark} label={b('calendarEnabled')} checked={calendar}
        disabled={tasks} change={value => toggleSchedule(false, value)} />}
      {can('priorityEnabled') && can('priorityField') && <Toggle dark={dark} label={b('priorityEnabled')}
        checked={settings.priorityEnabled === true}
        disabled={!settings.priorityEnabled && !priority && (!priorityId || !canCreate || !allowed.has('enum'))}
        change={togglePriority} />}
      {can('historyEnabled') && <Toggle dark={dark} label={b('historyEnabled')} checked={settings.historyEnabled !== false}
        change={historyEnabled => set({ historyEnabled })} />}
      {tasks && can('bookingEnabled') && <Toggle dark={dark} label={b('bookingEnabled')}
        checked={settings.bookingEnabled === true} change={bookingEnabled => set({ bookingEnabled })} />}
    </div>
    {Object.keys(cardDefaults).some(can) && <div className="max-w-2xl overflow-x-auto">
      <table className="w-full min-w-[36rem] table-fixed text-start text-sm">
        <caption className="pb-2 text-start font-bold text-base">{b('cardOpening')}</caption>
        <thead><tr className="text-muted">
          <td className="w-1/4" />
          <th scope="col" className="px-1 pb-1 text-start font-medium">{b('direct')}</th>
          <th scope="col" className="px-1 pb-1 text-start font-medium">{b('relationSource')}</th>
        </tr></thead>
        <tbody>{cardRows.map(([operation, direct, related]) => <tr key={operation}>
          <th scope="row" className="pe-2 text-start font-medium">{b(operation)}</th>
          {[direct, related].map(key => {
            const label = b(operation) + ' · ' + b(key === direct ? 'direct' : 'relationSource')
            return <td key={key} className="p-1">
              <SelectControl label={label} emptyLabel={label} appearance={input} width="full" disabled={!can(key)}
                items={cardMode.options} itemLabels={{ panel: b('sideCard'), dialog: b('modalCard') }}
                value={cardMode.safeParse(settings[key] ?? setting(item, key)?.value).data ?? cardDefaults[key]}
                onValueChange={value => { if (value) set({ [key]: value }) }} />
            </td>
          })}
        </tr>)}</tbody>
      </table>
    </div>}
    {calendar && <div className={columns}>
      {schedule.map(([binding]) => {
        if (!can(binding)) return null
        const candidates = active.flatMap(([key, { type }]) => {
          if (scheduleFields.some(name => name !== binding && settings[name] === key)) return []
          return scheduleFieldMatches(binding, type, start) ? [key] : []
        })
        if (!candidates.length && !text(binding)) return null
        return <Choice dark={dark} key={binding} label={b(binding)} items={['$none', ...candidates]}
          value={text(binding) || '$none'} display={fieldLabel} change={key => {
            const reset = binding === 'scheduleStartField' && (key === '$none' || definition.fields[key]?.type !== start)
            set({ [binding]: key === '$none' ? undefined : key, ...(reset &&
              { scheduleEndField: undefined, scheduleAllDayField: undefined, scheduleDurationField: undefined }) })
          }} />
      })}
      {!start && !hasDates && canCreate && allowed.has('datetime') && <ButtonControl label={b('createSchedule')}
        appearance={action} onClick={() => toggleSchedule(false, true)} />}
      {!start && <p className="text-sm text-muted">{b('noSchedule')}</p>}
    </div>}
  </section>
}
