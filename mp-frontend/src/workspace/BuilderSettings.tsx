import { Table, TableBody, TableRow, TableHead, TableCell, TableHeader } from '../components/ui/table'
import { factorySettings, FactoryReset } from './FactoryReset'
import { useState } from 'react'
import { ColorIconField } from '../ui/ColorIconField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { Choice, Description, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import {
  caption, captionTarget, compileFields, fieldCaption, newField, objectValue, primaryCardFields,
  priorityCatalog, setting, standardLinkKeys, titleName, translation, withSetting, withTranslation,
  type Definition, type DraftField, type Manager, type NewTitle, type ObjectSummary, type Settings,
} from './builder-model'
import { Predicate } from './BuilderRules'
import { cardColumns, cardDefaults, cardMode } from './schema'

const contactSwitches = ['contactEnabled', 'contactsEnabled'] as const
const cardRows = ['openRecord', 'createRecordCard'] as const

const pairs = 'grid min-w-0 grid-cols-1 items-start gap-2.5 @min-[34rem]:grid-cols-2'
const columns = 'grid min-w-0 grid-cols-1 items-start gap-2.5 @min-[34rem]:grid-cols-3'

type Props = {
  dark: boolean
  csrfToken?: string
  admin?: boolean
  item?: ObjectSummary
  draft: Definition
  fields: DraftField[]
  submittedFields?: DraftField[]
  contactObjects?: ObjectSummary[]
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

export function BuilderSettings({ dark, csrfToken, admin, contactObjects = [], item, draft, fields, submittedFields, catalogs, allowed, object, name, checked, keyIssue,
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
  const typeSetting = setting(item, 'objectType')
  const currentType = text('objectType') || String(typeSetting?.value ?? 'basic')
  const typeLabel = (key: string) => b('objectType.' + key)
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
  const enabled = (key: string) => (settings[key] ?? setting(item, key)?.value) === true
  const targetSetting = setting(item, 'contactTargets')
  const choices = targetSetting?.declaration?.choices
  const contacts = choices ? contactObjects.filter(target => choices.includes(target.key)) : contactObjects
  const targets = settings.contactTargets ?? targetSetting?.value
  const contactTargets = Array.isArray(targets) ? targets.filter((key): key is string => typeof key === 'string') : []
  // A published false keeps the generated field and its relation. Removing
  // any published target would need a storage migration even while hidden.
  const published = (key: keyof typeof standardLinkKeys) => typeof setting(item, key)?.value === 'boolean'
  const lockedTargets = contactSwitches.some(published) && Array.isArray(targetSetting?.value)
    ? targetSetting.value.filter((key): key is string => typeof key === 'string') : []
  const occupied = new Set([...Object.keys(definition.fields), ...item?.fields?.flatMap(field =>
    [field.key, ...field.attributes?.map(attr => attr.key) ?? []]) ?? []])
  if (!item) occupied.add(firstTitle.key)
  const conflict = (key: keyof typeof standardLinkKeys) =>
    !enabled(key) && !published(key) && standardLinkKeys[key].some(name => occupied.has(name))
  const fixedTargets = contactSwitches.some(enabled) && contactTargets.length === 1 ? contactTargets : lockedTargets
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
  return <section className="@container grid min-w-0 gap-4">
    {item?.instance === false && <FactoryReset dark={dark} item={item} overrides={draft.settings}
      settings={draft.settings ?? {}} update={settings => update({ ...draft, settings })} />}
    <h3 className="font-semibold">{b('basicSettings')}</h3>
    <div className={columns}>
      {item ? <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={object} /> :
        <TextEntry dark={dark} label={b('key')} value={object} change={setKey} description={b('invalidObject')}
          issue={checked && keyIssue ? b(keyIssue) : undefined} />}
      {can('objectType')
        ? <Choice dark={dark} label={b('objectType')} items={typeSetting?.declaration?.choices ?? ['basic', 'contact', 'catalog']}
          value={currentType} display={typeLabel} change={objectType => set({ objectType })} />
        : typeSetting && <CrmValue fieldType="text" widthUnits="full" label={b('objectType')} value={typeLabel(currentType)} />}
      {(can('color') || can('icon')) && <CrmField dark={dark} standalone widthUnits="full" fieldType="text" label={b('colorIcon')}>
        {control => <div className="flex w-fit">
          <ColorIconField label={control.label} dark={dark} icon={text('icon') || undefined} color={text('color') || undefined}
            onChange={({ color, icon }) => set({ ...(can('color') && { color }), ...(can('icon') && { icon }) })} />
        </div>}
      </CrmField>}
    </div>
    <div className={columns}>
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
    <div className={pairs}>
      {searchSetting?.editable && <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum"
        label={b('searchFields')} description={b('searchFieldsInfo')} disabled={!searchChoices.length}>
        {control => <MultiChoiceControl {...control} items={searchChoices} width="full"
          itemLabels={Object.fromEntries(searchChoices.map(key => [key, fieldLabel(key)]))}
          value={Array.isArray(selected) ? selected.filter((key): key is string => typeof key === 'string' && searchChoices.includes(key)) : []}
          onValueChange={searchFields => set({ searchFields })} emptyLabel={b('searchFields')} removeLabel={b('removeValue')} />}
      </CrmField>}
      {item && csrfToken && can('preventDeleteWhen') && <Predicate dark={dark} csrfToken={csrfToken} object={item.key}
        tagEditingOnly label={b('preventDeleteWhen')} value={settings.preventDeleteWhen} change={preventDeleteWhen => set({ preventDeleteWhen })} />}
    </div>
    {can('description') && <Description dark={dark} label={b('objectDescription')} value={text('description')}
      change={description => set({ description })} />}
    <div className={pairs}>
      {can('showNavigation') && <Toggle dark={dark} label={b('showNavigation')} checked={settings.showNavigation !== false}
        change={showNavigation => set({ showNavigation })} />}
    </div>
    <h3 className="font-semibold">{b('sections')}</h3>
    <div className={columns}>
      {primaryCardFields.map(cardToggle)}
      {can('calendarEnabled') && <Toggle dark={dark} label={b('calendarEnabled')} checked={calendar}
        disabled={tasks} change={calendarEnabled => set({ calendarEnabled })} />}
    </div>
    <div className={columns}>
      {can('priorityEnabled') && can('priorityField') && <Toggle dark={dark} label={b('priorityEnabled')}
        checked={settings.priorityEnabled === true}
        disabled={!settings.priorityEnabled && !priority && (!priorityId || !canCreate || !allowed.has('enum'))}
        change={togglePriority} />}
      {can('historyEnabled') && <Toggle dark={dark} label={b('historyEnabled')} checked={settings.historyEnabled !== false}
        change={historyEnabled => set({ historyEnabled })} />}
      {can('tasksEnabled') && <Toggle dark={dark} label={b('tasksEnabled')} checked={tasks}
        change={tasksEnabled => set({ tasksEnabled, calendarEnabled: true })} />}
    </div>
    <div className={pairs}>
      {tasks && can('bookingEnabled') && <Toggle dark={dark} label={b('bookingEnabled')}
        checked={settings.bookingEnabled === true} change={bookingEnabled => set({ bookingEnabled })} />}
    </div>
    {admin && ['allowCreateManual', 'allowCreateRelation', 'groupEnabled', 'assigneeEnabled', 'teamEnabled', ...contactSwitches, 'contactTargets'].some(can) && <>
      <h3 className="font-semibold">{b('specialLinks')}</h3>
      <div className={pairs}>
        {can('allowCreateManual') && <Toggle dark={dark} label={b('allowCreateManual')} checked={settings.allowCreateManual !== false}
          change={allowCreateManual => set({ allowCreateManual })} />}
        {can('allowCreateRelation') && <Toggle dark={dark} label={b('allowCreateRelation')} checked={settings.allowCreateRelation !== false}
          change={allowCreateRelation => set({ allowCreateRelation })} />}
      </div>
      <div className={pairs}>
        {can('groupEnabled') && <Toggle dark={dark} label={b('groupEnabled')} checked={enabled('groupEnabled')}
          change={groupEnabled => set({ groupEnabled })} />}
      </div>
      <div className={pairs}>
        {['assigneeEnabled', 'teamEnabled'].map(key => can(key) &&
          <Toggle key={key} dark={dark} label={b(key)} checked={enabled(key)}
            disabled={key === 'teamEnabled' && conflict(key)} change={value => set({ [key]: value })} />)}
      </div>
      <div className={pairs}>
        {contactSwitches.map(key => can(key) &&
          <Toggle key={key} dark={dark} label={b(key)} checked={enabled(key)}
            disabled={conflict(key) || !contacts.length && !enabled(key)} change={value => set({ [key]: value })} />)}
      </div>
      {can('contactTargets') && <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum"
        label={b('contactTargets')} disabled={!contacts.length || !contactSwitches.some(enabled)}>
        {control => <MultiChoiceControl {...control} items={contacts.map(target => target.key)} width="full"
          itemLabels={Object.fromEntries(contacts.map(target => [target.key, caption(target)]))}
          value={contactTargets} fixedValues={fixedTargets} onValueChange={contactTargets => set({ contactTargets })}
          emptyLabel={b('contactTargets')} removeLabel={b('removeValue')} />}
      </CrmField>}
    </>}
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
