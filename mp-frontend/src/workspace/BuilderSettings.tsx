import { ButtonControl } from '../ui/ActionControls'
import { ColorIconField } from '../ui/ColorIconField'
import { CrmField, CrmValue } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Choice, Description, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import {
  boardFieldAvailable, boardTotalOperations, canGroupBoard, caption, compileFields, newField, objectValue,
  priorityCatalog, scheduleFieldMatches, setting, withSetting,
  type Definition, type DraftField, type Manager, type ObjectSummary, type Settings,
} from './builder-model'
import { stageOptions } from './pipeline-editor'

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
  item?: ObjectSummary
  draft: Definition
  fields: DraftField[]
  catalogs: Manager['optionCatalogs']
  allowed: Set<string>
  object: string
  name: string
  checked: boolean
  keyIssue?: string
  setKey: (value: string) => void
  setName: (value: string) => void
  update: (next: Definition) => void
  addFields: (next: DraftField[]) => void
}

export function BuilderSettings({ dark, item, draft, fields, catalogs, allowed, object, name, checked, keyIssue,
  setKey, setName, update, addFields }: Props) {
  const { action, b } = useBuilderLabels(dark)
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
    const value = typeof label === 'string' ? label : field ? caption(field) : key
    return value !== key ? value + ' · ' + key : key
  }
  const titles = setting(item, 'titleField')?.declaration?.choices ?? ['name']
  const title = text('titleField') || String(setting(item, 'titleField')?.value ?? 'name')
  const tasks = settings.tasksEnabled === true
  const hasDates = active.some(([, field]) => field.type === 'date' || field.type === 'datetime')
  const calendar = tasks || (settings.calendarEnabled ?? (!!settings.scheduleStartField || !!item && hasDates)) === true
  const start = definition.fields[text('scheduleStartField')]?.type
  const canCreate = !item || item.addFields
  function toggleSchedule(task: boolean, enabled: boolean) {
    const patch: Settings = task ? { tasksEnabled: enabled } : { calendarEnabled: enabled }
    if (task) patch.calendarEnabled = true
    if (enabled && !settings.scheduleStartField && canCreate) {
      // New schedule fields are ordinary pending fields. Avoid claiming any
      // existing field by name alone, including archived or hidden members.
      const taken = new Set([...Object.keys(definition.fields), ...item?.fields?.map(field => field.key) ?? []])
      const added: DraftField[] = []
      for (const [binding, base, type] of schedule) {
        if (!can(binding) || settings[binding] || !allowed.has(type)) continue
        let key: string = base
        for (let n = 2; taken.has(key); n++) key = base + n
        taken.add(key)
        added.push({ ...newField(), type, key, label: b(binding), settings: type === 'boolean' ? { defaultValue: false } : {} })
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
    let key = 'priority'
    for (let n = 2; taken.has(key); n++) key = 'priority' + n
    addFields([...fields, { ...newField(), type: 'enum', key, label: b('priorityEnabled'),
      catalog: priorityId, settings: { defaultValue: 'normal' } }])
    set({ priorityEnabled: true, priorityField: key })
  }
  const eligible = setting(item, 'kanbanField')?.declaration?.choices
  const boards = active.flatMap(([key, field]) => {
    if (eligible && item?.fields?.some(f => f.key === key) && !eligible.includes(key)) return []
    if (!canGroupBoard(field)) return []
    const count = stageOptions(definition, key, catalogs).length
    return count > 0 && count <= 31 ? [key] : []
  })
  const selectedBoard = stage || text('kanbanField')
  const board = selectedBoard || boards[0]
  const kanban = !!stage || (settings.kanbanEnabled ?? (!!item && !!board)) === true
  const lanes = board ? stageOptions(definition, board, catalogs).filter(option => option.active) : []
  const total = text('kanbanTotalField')
  const operations = (key: string) => boardTotalOperations(definition.fields[key], item?.fields?.find(entry => entry.key === key))
  const published = setting(item, 'kanbanTotalField')?.declaration?.choices ?? []
  const totals = published.filter(key => !definition.fields[key] || boardFieldAvailable(definition.fields[key]))
  const added = new Set(fields.map(field => field.key))
  for (const [key, field] of active) {
    if ((!item || added.has(key)) && boardFieldAvailable(field) && operations(key).length) totals.push(key)
  }
  const creation = settings.kanbanCreateInOptions
  return <section className="@container grid min-w-0 gap-4">
    <div className={columns}>
      {item ? <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={object} framed /> :
        <TextEntry dark={dark} label={b('key')} value={object} change={setKey} description={b('invalidObject')}
          issue={checked && keyIssue ? b(keyIssue) : undefined} />}
      <TextEntry dark={dark} label={b('singularLabel')} value={name} change={setName} disabled={!can('label')}
        issue={checked && !name.trim() ? b('missingName') : undefined} />
      <TextEntry dark={dark} label={b('pluralLabel')} value={text('pluralLabel')} required={false} disabled={!can('pluralLabel')}
        change={pluralLabel => set({ pluralLabel })} />
    </div>
    <div className="grid min-w-0 gap-2.5 @min-[34rem]:grid-cols-[3fr_1fr_2fr]">
      {can('description') && <Description dark={dark} label={b('description')} value={text('description')}
        change={description => set({ description })} />}
      {(can('color') || can('icon')) && <CrmField dark={dark} standalone widthUnits="full" fieldType="text" label={b('colorIcon')}>
        {control => <div className="flex w-fit">
          <ColorIconField label={control.label} dark={dark} icon={text('icon') || undefined} color={text('color') || undefined}
            onChange={({ color, icon }) => set({ ...(can('color') && { color }), ...(can('icon') && { icon }) })} />
        </div>}
      </CrmField>}
      {can('titleField') && <Choice dark={dark} label={b('titleField')} items={[...new Set([...titles, title,
        ...fields.filter(field => ['short_text', 'long_text', 'email', 'phone'].includes(field.type)).map(field => field.key)])]} value={title}
        display={fieldLabel} change={titleField => set({ titleField })} />}
    </div>
    <div className={columns}>
      {can('showNavigation') && <Toggle dark={dark} label={b('showNavigation')} checked={settings.showNavigation !== false}
        change={showNavigation => set({ showNavigation })} />}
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
    {!item && <div className={columns}>
      <TextEntry dark={dark} label={b('titleLabel')} required={false}
        value={String(draft.fields?.name?.settings?.label ?? '')} change={value => {
          const next = { ...draft.fields }
          if (value) next.name = { type: 'short_text', settings: { label: value } }
          else delete next.name
          update({ ...draft, fields: next })
        }} />
    </div>}
    {can('kanbanEnabled') && <section className="grid min-w-0 gap-2 border-t border-divider pt-3">
      <h2 className="text-sm font-semibold">{b('boardSettings')}</h2>
      <div className={columns}>
        <Toggle dark={dark} label={b('kanbanEnabled')} checked={kanban} disabled={!!stage}
          change={kanbanEnabled => set({ kanbanEnabled, ...(kanbanEnabled && board && { kanbanField: board }) })} />
        {kanban && board && <Choice dark={dark} label={b('kanbanField')} value={selectedBoard || '$none'}
          items={stage ? [stage] : ['$none', ...boards]}
          display={fieldLabel} disabled={!!stage || !can('kanbanField')}
          change={key => set({ kanbanField: key === '$none' ? undefined : key, kanbanCreateInOptions: undefined })} />}
        {kanban && can('kanbanColorColumns') && <Toggle dark={dark} label={b('kanbanColorColumns')} checked={settings.kanbanColorColumns !== false}
          change={kanbanColorColumns => set({ kanbanColorColumns })} />}
      </div>
      {stage && <p className="text-sm text-muted">{b('pipelineLinked')}</p>}
      {kanban && !board && <p className="text-sm text-muted">{b('noBoardFields')}</p>}
      {kanban && (board || total) && <div className={columns}>
        {lanes.length > 0 && !stage && can('kanbanCreateInOptions') && <CrmField dark={dark} standalone widthUnits="full"
          label={b('kanbanCreateInOptions')} fieldType="multi_enum">
          {control => <MultiChoiceControl {...control} items={lanes.map(lane => lane.key)}
            itemLabels={Object.fromEntries(lanes.map(lane => [lane.key, lane.label]))}
            value={Array.isArray(creation) ? creation.filter(item => typeof item === 'string') : []}
            emptyLabel={b('allColumns')} removeLabel={b('removeValue')}
            onValueChange={keys => set({ kanbanField: board, kanbanCreateInOptions: keys.length ? keys : undefined })} />}
        </CrmField>}
        {can('kanbanTotalField') && <Choice dark={dark} label={b('kanbanTotalField')} value={total || '$none'}
          items={['$none', ...totals]} display={fieldLabel} change={key => set({ kanbanTotalField: key === '$none' ? undefined : key,
            kanbanTotalOperation: key === '$none' ? undefined : operations(key)[0] })} />}
        {total && <Choice dark={dark} label={b('kanbanTotalOperation')} items={operations(total)} display={key => b('total.' + key)}
          value={text('kanbanTotalOperation') || operations(total)[0]} change={kanbanTotalOperation => set({ kanbanTotalOperation })} />}
      </div>}
    </section>}
  </section>
}
