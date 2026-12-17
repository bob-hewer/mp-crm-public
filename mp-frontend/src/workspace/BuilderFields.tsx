import { IconX } from '@tabler/icons-react'
import { useState, type ReactNode } from 'react'
import { Modal } from '../ui/Modal'
import { optionLabel, type CatalogOption } from '../ui/catalog-model'
import { FieldCatalog, catalogOptions } from './BuilderOptions'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { CardSection } from '../ui/card/CardSection'
import { ComboboxControl, SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { SwitchControl, TextareaControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { BuilderParameters, commonSettings, FieldBasics, type FieldParameters } from './BuilderParameters'
import { BuilderFieldPreview } from './BuilderFieldPreview'
import { BuilderRelationTables } from './BuilderRelationTables'
import { TaskFieldScope } from './TaskFieldScope'
import {
  destinations, generated, multipleRelation, relation, relationType, setting, taskScopeProblem, withSetting,
  type DraftField, type Manager, type ObjectSummary,
} from './builder-model'
import { useLabels } from './runtime'

export function useBuilderLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, dark,
    b: (key: string) => ui.i18n._('builder.' + key),
    action: { ...ui.action, size: 'md' } as const,
    primary: { ...ui.primary, size: 'md' } as const,
  }
}

type Entry = { dark: boolean; label: string; value: string; change: (value: string) => void; disabled?: boolean }

export function TextEntry({ value, change, required = true, ...props }: Entry & {
  issue?: string; description?: string; required?: boolean
}) {
  return <CrmField {...props} standalone widthUnits="full" fieldType="text" required={required}>
    {control => <InputControl {...control} value={value} onValueChange={change} />}
  </CrmField>
}

export function Choice({ items, display, value, change, ...props }: Entry & {
  items: readonly string[]
  display?: (key: string) => string
  description?: string
}) {
  return <CrmField {...props} standalone widthUnits="full" fieldType="enum">
    {control => <SelectControl {...control} items={items} width="full" emptyLabel={props.label}
      itemLabels={display && Object.fromEntries((value && !items.includes(value) ? [...items, value] : items)
        .map(key => [key, display(key)]))}
      value={value || null} onValueChange={selected => { if (selected) change(selected) }} />}
  </CrmField>
}

export function Toggle({ checked, change, ...props }: {
  dark: boolean; label: string; disabled?: boolean; checked: boolean; change: (checked: boolean) => void
}) {
  return <CrmField {...props} standalone hideLabel widthUnits="full" fieldType="boolean">
    {control => <SwitchControl {...control} checked={checked} onCheckedChange={change}
      appearance={{ ...control.appearance, variant: 'none' }} />}
  </CrmField>
}

function FieldTypeChoice({ dark, value, items, change }: Omit<Entry, 'label'> & { items: string[] }) {
  const { b, i18n } = useBuilderLabels(dark)
  const lower = (text: string) => text.trim().toLocaleLowerCase(i18n.locale)
  const about = (key: string) => b('about.' + key)
  return <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={b('type')}>
    {control => <ComboboxControl {...control} items={items} value={value} width="full" emptyLabel={b('noType')}
      itemToStringLabel={b} itemDescription={about}
      filter={(key, query) => lower([b(key), key, about(key)].join(' ')).includes(lower(query))}
      onValueChange={key => { if (key && key !== value) change(key) }} />}
  </CrmField>
}

export function Description({ value, change, ...props }: Entry) {
  return <CrmField {...props} standalone widthUnits="full" fieldType="long_text">
    {control => <TextareaControl {...control} value={value} onValueChange={change} />}
  </CrmField>
}

export function FieldDialogFrame({ dark, title, children, close, save, blocked }: {
  dark: boolean; title: string; children: ReactNode; close: () => void; save?: () => void; blocked?: boolean
}) {
  const { action, primary, t, b } = useBuilderLabels(dark)
  return <Modal title={title} open onClose={close} initialFocus="dialog">
    <section className="@container flex max-h-[calc(100dvh-20px)] w-[630px] max-w-full flex-col gap-2.5 p-1.25">
      <header className="flex items-center justify-between gap-2">
        <h2 className="truncate px-1 font-semibold">{title}</h2>
        <ButtonControl label={t('close')} appearance={{ ...action, variant: 'ghost' }} iconOnly leading={<IconX />} onClick={close} />
      </header>
      <div className="flex min-h-0 min-w-0 flex-col gap-2.5 overflow-auto overscroll-contain [&>*]:shrink-0">{children}</div>
      <footer className="flex justify-end gap-2">
        <ButtonControl label={t(save ? 'cancel' : 'back')} appearance={dialogSecondary(dark)} onClick={close} />
        {save && <ButtonControl label={b('applyField')} appearance={primary} disabled={blocked} onClick={save} />}
      </footer>
    </section>
  </Modal>
}

export function FieldEditor({ dark, csrfToken, initial, types, targets, object, objects, catalogs, fieldTypes,
  drafts, local, allowPipeline, allowCardTables, problem, conditions, apply, close, title }: {
  dark: boolean
  csrfToken: string
  initial: DraftField
  title: string
  types: string[]
  targets: string[]
  object: string
  objects: ObjectSummary[]
  fieldTypes: Manager['fieldTypes']
  drafts?: DraftField[]
  local: string[]
  catalogs: Manager['optionCatalogs']
  allowPipeline: boolean
  allowCardTables?: boolean
  problem: (field: DraftField) => string | undefined
  conditions: Map<string, string>
  apply: (next: DraftField, changed?: CatalogOption[]) => void
  close: () => void
}) {
  const { action, b, i18n } = useBuilderLabels(dark)
  const [field, setField] = useState(initial)
  const [changed, setChanged] = useState<CatalogOption[]>()
  const [blocked, setBlocked] = useState(false)
  const [checked, check] = useState(false)
  const issue = problem(field)
  const scoped = object === 'Task' && setting(objects.find(item => item.key === object), 'taskFieldScopes')?.editable
  const scopeIssue = taskScopeProblem(field.taskScope, field.settings, field.required || !!field.when)
  function update(patch: Partial<DraftField>) {
    setField({ ...field, ...patch, ...patch.settings?.hidden === true && { taskScope: undefined } })
  }
  const options = field.type === 'enum' || field.type === 'multi_enum'
  const entries = field.catalog ? changed ?? catalogOptions(catalogs[field.catalog]?.options ?? []) : field.options
  const stages = field.pipeline ? entries : []
  const keys = stages.map(option => option.key)
  const captions = Object.fromEntries(stages.map(item => [item.key, item.label]))
  const optionValues = options ? entries.map(item => ({ ...item, label: optionLabel(item, i18n.locale) })) : undefined
  const descriptor = fieldTypes.find(type => type.key === field.type)
  const summary = { key: field.key, open: true, properties: descriptor?.properties }
  const parameters: FieldParameters = { dark, csrfToken, type: field.type, field: summary, optionValues, settings: field.settings,
    update: settings => update({ settings }), object, objects, fieldTypes, drafts, local, creating: true,
    stage: field.pipeline, required: field.required || !!field.when }
  const catalog = catalogs[field.catalog]
  const requiredControl = !generated.has(field.type) && field.type !== 'image' && setting(summary, 'required')?.editable !== false &&
    (conditions.size || field.when ?
      <Choice dark={dark} label={b('required')} items={['$no', '$yes', ...conditions.keys()]}
        display={key => key === '$yes' ? b('always') : key === '$no' ? b('optional') : b('if') + ' ' + conditions.get(key)}
        value={field.when || (field.required ? '$yes' : '$no')}
        change={key => update({ required: key === '$yes', when: key.startsWith('$') ? '' : key })} /> :
      <Toggle dark={dark} label={b('required')} checked={field.required} change={required => update({ required })} />)
  const owners = objects.find(o => o.key === field.target)?.fields?.filter(f => {
    const value = relation.safeParse(f.properties?.find(p => p.path === '/relation')?.value).data
    return value?.targets.includes(object) && !value.inverseOf
  }).map(f => f.key) ?? []
  return <FieldDialogFrame dark={dark} title={title} close={close} blocked={blocked || !!scopeIssue} save={() => {
    check(true)
    if (!issue && !blocked) apply(field, changed)
  }}>
    <FieldBasics {...parameters} draftRequired={requiredControl}>
      <TextEntry dark={dark} label={b('fieldKey')} description={b('invalidField')} value={field.key}
        change={key => update({ key })} />
      <TextEntry dark={dark} label={b('fieldName')} value={field.label} change={label => update({ label })} />
      <FieldTypeChoice dark={dark} items={types} value={field.type} change={type => {
        setChanged(undefined)
        setBlocked(false)
        const target = { ...summary, properties: fieldTypes.find(item => item.key === type)?.properties }
        const required = !generated.has(type) && type !== 'image' && setting(target, 'required')?.editable !== false
        update({ type, settings: commonSettings(field.settings, target), target: '', targets: [],
          catalog: '', inverse: '', cascade: false, cardTable: undefined, pipeline: false, reopen: false, moves: new Map(),
          when: required ? field.when : '', required: required && field.required })
      }} />
    </FieldBasics>
    {scoped && field.settings.hidden !== true && <TaskFieldScope dark={dark} csrfToken={csrfToken} value={field.taskScope} issue={scopeIssue}
      change={taskScope => update({ taskScope })} />}
    {field.type.startsWith('relation') && <Choice dark={dark} label={b('target')} items={targets} value={field.target}
      change={target => update({ target, inverse: '' })} />}
    {field.type.startsWith('parent') && <CrmField standalone dark={dark} widthUnits="full"
      fieldType="multi_enum" label={b('targets')} required>
      {control => <MultiChoiceControl {...control} items={targets} value={field.targets}
        emptyLabel={b('missingTarget')} removeLabel={b('removeTarget')} onValueChange={targets => update({ targets })} />}
    </CrmField>}
    {owners.length > 0 && <Choice dark={dark} label={b('inverse')} items={['$owner', ...owners]}
      display={key => key === '$owner' ? b('independent') : key} value={field.inverse || '$owner'}
      change={value => update({ inverse: value === '$owner' ? '' : value })} />}
    {relationType(field.type) && <Toggle dark={dark} label={b('cascade')} checked={field.cascade}
      change={cascade => update({ cascade })} />}
    {allowCardTables && multipleRelation(field.type) && !field.settings.hidden &&
      <BuilderRelationTables dark={dark} value={field.cardTable} change={cardTable => update({ cardTable })} />}
    {field.type === 'image' && <Choice dark={dark} label={b('imageMode')} items={['none', 'avatar', 'cover']}
      display={key => b(key === 'none' ? 'plainImage' : key)} value={field.mode} change={mode => update({ mode })} />}
    {options && <FieldCatalog dark={dark} catalogs={catalogs} objects={objects} id={field.catalog}
      options={entries} onBlocked={setBlocked} select={field.pipeline ? undefined : catalog => {
        setChanged(undefined)
        const settings = withSetting(field.settings, 'defaultValue', undefined)
        if (catalogs[catalog]?.readOnly || catalogs[catalog]?.pipelineBound) delete settings.allowCustomOptions
        update({ catalog, settings })
      }} update={options => field.catalog ? setChanged(options) : update({ options })} />}
    <div className="grid items-end gap-2.5 empty:hidden @min-[26rem]:grid-cols-2">
      {options && !field.pipeline && setting(summary, 'allowCustomOptions')?.editable &&
        <Toggle label={b('allowCustomOptions')} dark={dark} disabled={catalog?.readOnly || catalog?.pipelineBound}
          checked={field.settings.allowCustomOptions === true}
          change={value => update({ settings: withSetting(field.settings, 'allowCustomOptions', value) })} />}
      {field.type === 'enum' && allowPipeline && !field.catalog && <Toggle dark={dark} label={b('pipeline')} checked={field.pipeline}
        change={pipeline => update({ pipeline, reopen: false, required: false, when: '',
          settings: withSetting(withSetting(field.settings, 'defaultValue', undefined), 'allowCustomOptions', undefined) })} />}
      {field.pipeline && <Toggle dark={dark} label={b('reopen')} checked={field.reopen} change={reopen => update({ reopen })} />}
    </div>
    {field.pipeline && <p className="text-sm text-muted">{b('pipelineHint')}</p>}
    {field.pipeline && <CardSection dark={dark} title={b('editMoves')}>
      <div className="grid gap-3 pt-2">
        {keys.length >= 3 && keys.every(Boolean) && new Set(keys).size === keys.length &&
          keys.slice(0, -2).map(from => <CrmField key={from} standalone dark={dark} widthUnits="full"
            fieldType="multi_enum" label={b('movesFrom') + ' ' + captions[from]}>
            {control => <MultiChoiceControl {...control} items={keys.filter(to => to !== from)} itemLabels={captions}
              value={destinations(field, keys, from)} emptyLabel={b('noMoves')} removeLabel={b('remove')}
              onValueChange={next => update({ moves: new Map(field.moves).set(from, next) })} />}
          </CrmField>)}
        <ButtonControl label={b('resetMoves')} appearance={action} disabled={!field.moves.size}
          onClick={() => update({ moves: new Map() })} />
      </div>
    </CardSection>}
    {descriptor && <BuilderParameters {...parameters} />}
    {descriptor && <BuilderFieldPreview dark={dark} csrfToken={csrfToken} object={object} name={field.key} descriptor={descriptor}
      settings={{ ...field.settings, label: field.label, required: field.required || field.pipeline,
        ...(optionValues && { options: optionValues }), ...(field.pipeline && keys.length && { defaultValue: keys[0] }) }}
      targets={field.target ? [field.target] : field.targets} />}
    {checked && issue && <Alert dark={dark} tone="error" title={b(issue)} />}
  </FieldDialogFrame>
}
