import { Table, TableBody, TableRow, TableHead, TableCell, TableHeader } from '../components/ui/table'
import { factorySettings, FactoryReset } from './FactoryReset'
import { useState } from 'react'
import { CardSection } from '../ui/card/CardSection'
import { stageOptions } from './pipeline-editor'
import { ColorIconField } from '../ui/ColorIconField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { Choice, Description, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import {
  boardFieldAvailable, boardTotalOperations, canGroupBoard, captionTarget, compileFields, fieldCaption, newField, objectValue, primaryCardFields,
  priorityCatalog, setting, titleName, translation, withSetting, withTranslation,
  type Definition, type DraftField, type Manager, type NewTitle, type ObjectSummary, type Settings,
} from './builder-model'
import { Predicate } from './BuilderRules'
import { cardColumns, cardDefaults, cardMode } from './schema'

const cardRows = ['openRecord', 'createRecordCard'] as const

const columns = 'grid min-w-0 grid-cols-1 items-start gap-2.5 @min-[34rem]:grid-cols-2 @min-[52rem]:grid-cols-3'

type Props = {
  dark: boolean
  csrfToken?: string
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

export function BuilderSettings({ dark, csrfToken, admin, item, draft, fields, submittedFields, catalogs, allowed, object, name, checked, keyIssue,
  firstTitle, titleIssue, setTitle, setKey, setName, update, addFields }: Props) {
  const { input, b, i18n: { locale } } = useBuilderLabels(dark)
  const settings = { ...factorySettings(item, item?.instance === false), ...draft.settings }
  const can = (key: string) => !item || setting(item, key)?.editable === true
  const text = (key: string) => typeof settings[key] === 'string' ? settings[key] : ''
  function set(values: Record<string, Settings[string] | undefined>) {
    let next = draft.settings ?? {}
    for (const [key, value] of Object.entries(values)) if (can(key)) next = withSetting(next, key, value)
    update({ ...draft, settings: next })
  }
  const definition = compileFields(draft, name, fields)
  const active = Object.entries(definition.fields).filter(([, field]) => !field.settings?.deleted && !field.settings?.archived)
  const fieldLabel = (key: string) => {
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
  const searchSetting = setting(item, 'searchFields')
  const searchChoices = (searchSetting?.declaration?.choices ?? []).filter(key => {
    const options = definition.fields[key]?.settings
    return key !== title && !options?.archived && !options?.deleted && !options?.hidden
  })
  const selected = settings.searchFields ?? searchSetting?.value
  const [editedPlural, setEditedPlural] = useState<string>()
  const plural = editedPlural ?? translation(settings, locale).pluralLabel
  const pluralTarget = captionTarget(item, locale, 'pluralLabel')
  const tasks = settings.tasksEnabled === true
  const calendar = tasks || (settings.calendarEnabled ?? !!settings.scheduleStartField) === true
  const canCreate = !item || item.addFields
  function cardToggle({ key, type }: typeof primaryCardFields[number]) {
    const pending = fields.find(field => field.key === key)
    const published = item?.fields?.find(field => field.key === key)
    const field = pending ?? draft.fields?.[key]
    const options = field?.settings
    const presentation = objectValue(options?.presentation)
    const active = field?.type === type && !options?.archived && !options?.deleted && !options?.hidden
    const fixed = !field && item?.instance === false && !!published && !published.open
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
  // These defaults are independent of each tab's grouping and pipeline.
  const boards = active.flatMap(([key, field]) => {
    if (!canGroupBoard(field)) return []
    const count = stageOptions(definition, key, catalogs).length
    return count > 0 && count <= 31 ? [key] : []
  })
  const group = text('kanbanField')
  const lanes = group ? stageOptions(definition, group, catalogs, locale).filter(option => option.active) : []
  const creation = settings.kanbanCreateInOptions
  const total = text('kanbanTotalField')
  const operations = (key: string) => boardTotalOperations(definition.fields[key], item?.fields?.find(entry => entry.key === key))
  const totals = active.flatMap(([key, field]) => boardFieldAvailable(field) && operations(key).length ? [key] : [])
  const display = (key: string) => key === '$none' ? '—' : fieldLabel(key)
  return <section className="@container grid min-w-0 gap-4">
    {item?.instance === false && <FactoryReset dark={dark} item={item} overrides={draft.settings}
      settings={draft.settings ?? {}} update={settings => update({ ...draft, settings })} />}
    <div className={columns}>
      {item ? <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={object} /> :
        <TextEntry dark={dark} label={b('key')} value={object} change={setKey} description={b('invalidObject')}
          issue={checked && keyIssue ? b(keyIssue) : undefined} />}
      <TextEntry dark={dark} label={b('singularLabel')} value={name} change={setName}
        disabled={!can('label') || captionTarget(item, locale, 'label') === 'readonly'}
        issue={checked && !name.trim() ? b('missingName') : undefined} />
      <TextEntry dark={dark} label={b('pluralLabel')} value={typeof plural === 'string' ? plural : text('pluralLabel')}
        required={false} disabled={!can('pluralLabel') || pluralTarget === 'readonly'} change={pluralLabel => {
          if (pluralTarget === 'translation') {
            setEditedPlural(pluralLabel)
            update({ ...draft, settings: withTranslation(draft.settings ?? {}, locale, 'pluralLabel', pluralLabel) })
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
    {item && csrfToken && can('preventDeleteWhen') && <Predicate dark={dark} csrfToken={csrfToken} object={item.key}
      label={b('preventDeleteWhen')} value={settings.preventDeleteWhen} change={preventDeleteWhen => set({ preventDeleteWhen })} />}
    {searchSetting?.editable && <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum"
      label={b('searchFields')} description={b('searchFieldsInfo')} disabled={!searchChoices.length}>
      {control => <MultiChoiceControl {...control} items={searchChoices} width="full"
        itemLabels={Object.fromEntries(searchChoices.map(key => [key, fieldLabel(key)]))}
        value={Array.isArray(selected) ? selected.filter((key): key is string => typeof key === 'string' && searchChoices.includes(key)) : []}
        onValueChange={searchFields => set({ searchFields })} emptyLabel={b('searchFields')} removeLabel={b('removeValue')} />}
    </CrmField>}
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
      {can('allowCreateManual') && <Toggle dark={dark} label={b('allowCreateManual')} checked={settings.allowCreateManual !== false}
        change={allowCreateManual => set({ allowCreateManual })} />}
      {can('allowCreateRelation') && <Toggle dark={dark} label={b('allowCreateRelation')} checked={settings.allowCreateRelation !== false}
        change={allowCreateRelation => set({ allowCreateRelation })} />}
      {primaryCardFields.map(cardToggle)}
      {admin && ['assigneeEnabled', 'groupEnabled'].map(key => can(key) &&
        <Toggle key={key} dark={dark} label={b(key)} checked={(settings[key] ?? setting(item, key)?.value) === true}
          change={enabled => set({ [key]: enabled })} />)}
      {can('tasksEnabled') && <Toggle dark={dark} label={b('tasksEnabled')} checked={tasks}
        change={tasksEnabled => set({ tasksEnabled, calendarEnabled: true })} />}
      {can('calendarEnabled') && <Toggle dark={dark} label={b('calendarEnabled')} checked={calendar}
        disabled={tasks} change={calendarEnabled => set({ calendarEnabled })} />}
      {can('priorityEnabled') && can('priorityField') && <Toggle dark={dark} label={b('priorityEnabled')}
        checked={settings.priorityEnabled === true}
        disabled={!settings.priorityEnabled && !priority && (!priorityId || !canCreate || !allowed.has('enum'))}
        change={togglePriority} />}
      {can('historyEnabled') && <Toggle dark={dark} label={b('historyEnabled')} checked={settings.historyEnabled !== false}
        change={historyEnabled => set({ historyEnabled })} />}
      {tasks && can('bookingEnabled') && <Toggle dark={dark} label={b('bookingEnabled')}
        checked={settings.bookingEnabled === true} change={bookingEnabled => set({ bookingEnabled })} />}
    </div>
    {item?.properties?.some(p => p.editable && p.path.startsWith('/settings/kanban') && p.path !== '/settings/kanbanColumns') &&
      <CardSection dark={dark} title={b('boardSettings')} expanded={false}>
        <div className={columns}>
          {can('kanbanEnabled') && <Toggle dark={dark} label={b('kanbanEnabled')} checked={settings.kanbanEnabled === true}
            change={kanbanEnabled => set({ kanbanEnabled, ...kanbanEnabled && !group && { kanbanField: boards[0] } })} />}
          {can('kanbanField') && <Choice dark={dark} label={b('kanbanField')} value={group || '$none'}
            items={['$none', ...boards]} display={display}
            change={key => set({ kanbanField: key === '$none' ? undefined : key, kanbanCreateInOptions: undefined })} />}
          {can('kanbanColorColumns') && <Toggle dark={dark} label={b('kanbanColorColumns')} checked={settings.kanbanColorColumns !== false}
            change={kanbanColorColumns => set({ kanbanColorColumns })} />}
          {lanes.length > 0 && can('kanbanCreateInOptions') && <CrmField dark={dark} standalone widthUnits="full"
            label={b('kanbanCreateInOptions')} fieldType="multi_enum">
            {control => <MultiChoiceControl {...control} items={lanes.map(lane => lane.key)}
              itemLabels={Object.fromEntries(lanes.map(lane => [lane.key, lane.label]))}
              value={Array.isArray(creation) ? creation.filter(item => typeof item === 'string') : []}
              emptyLabel={b('allColumns')} removeLabel={b('removeValue')}
              onValueChange={keys => set({ kanbanCreateInOptions: keys.length ? keys : undefined })} />}
          </CrmField>}
          {can('kanbanTotalField') && <Choice dark={dark} label={b('kanbanTotalField')} value={total || '$none'}
            items={['$none', ...totals]} display={display} change={key => set({ kanbanTotalField: key === '$none' ? undefined : key,
              kanbanTotalOperation: key === '$none' ? undefined : operations(key)[0] })} />}
          {total && can('kanbanTotalOperation') && <Choice dark={dark} label={b('kanbanTotalOperation')} items={operations(total)}
            display={key => b('total.' + key)} value={text('kanbanTotalOperation') || operations(total)[0]}
            change={kanbanTotalOperation => set({ kanbanTotalOperation })} />}
        </div>
      </CardSection>}
    {Object.keys(cardDefaults).some(can) && <div className="max-w-full overflow-x-auto">
      <Table className="choice-matrix w-full min-w-[44rem] table-fixed caption-top text-start">
        <caption className="pb-2 text-start font-bold text-base">{b('cardOpening')}</caption>
        <TableHeader><TableRow className="text-muted">
          <TableCell className="w-36" />
          {Object.values(cardColumns).map(({ label }) =>
            <TableHead key={label} scope="col" className="px-1 pb-1 text-start font-medium">{b(label)}</TableHead>)}
        </TableRow></TableHeader>
        <TableBody>{cardRows.map(operation => <TableRow key={operation}>
          <TableHead scope="row" className="ps-0 pe-2 text-start font-medium">{b(operation)}</TableHead>
          {Object.values(cardColumns).map(column => {
            const key = column[operation]
            const label = b(operation) + ' · ' + b(column.label)
            return <TableCell key={key} className="p-1">
              <SelectControl label={label} emptyLabel={label} appearance={input} width="full" disabled={!can(key)}
                items={cardMode.options} itemLabels={{ panel: b('sideCard'), dialog: b('modalCard') }}
                value={cardMode.safeParse(settings[key] ?? setting(item, key)?.value).data ?? cardDefaults[key]}
                onValueChange={value => { if (value) set({ [key]: value }) }} />
            </TableCell>
          })}
        </TableRow>)}</TableBody>
      </Table>
    </div>}
  </section>
}
