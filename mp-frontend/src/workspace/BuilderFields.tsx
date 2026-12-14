import { Combobox } from '@base-ui/react/combobox'
import { IconTrash } from '@tabler/icons-react'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { ComboboxEntry, ComboboxPopup, itemClasses, SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { SwitchControl, TextareaControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { BuilderParameters } from './BuilderParameters'
import { BuilderFieldPreview } from './BuilderFieldPreview'
import {
  choices, destinations, generated, relation, relationType, setting, withSetting,
  type DraftField, type Manager, type ObjectSummary, type Settings,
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
}) {
  return <CrmField {...props} standalone widthUnits="full" fieldType="enum">
    {control => <SelectControl {...control} items={items} width="full" emptyLabel={props.label}
      itemLabels={display && Object.fromEntries(items.map(key => [key, display(key)]))}
      value={value || null} onValueChange={selected => { if (selected) change(selected) }} />}
  </CrmField>
}

export function Toggle({ checked, change, ...props }: {
  dark: boolean; label: string; checked: boolean; change: (checked: boolean) => void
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
    {control => <Combobox.Root<string> items={items} autoHighlight value={value} itemToStringLabel={b}
      filter={(key, query) => lower([b(key), key, about(key)].join(' ')).includes(lower(query))}
      onValueChange={key => { if (key && key !== value) change(key) }}>
      <ComboboxEntry {...control} items={items} width="full" emptyLabel={b('noType')} />
      <ComboboxPopup emptyLabel={b('noType')}>
        <Combobox.List>
          {(key: string) => <Combobox.Item key={key} value={key} aria-label={b(key)} aria-description={about(key)}
            className={itemClasses(control.appearance) + ' h-auto! py-2!'}>
            <span className="grid gap-1 whitespace-normal">
              <span>{b(key)}</span>
              <span className="text-xs font-normal text-muted">{about(key)}</span>
            </span>
          </Combobox.Item>}
        </Combobox.List>
      </ComboboxPopup>
    </Combobox.Root>}
  </CrmField>
}

export function FieldEditor({ dark, csrfToken, field, types, targets, object, objects, catalogs, catalogValues, fieldTypes, drafts, local, allowPipeline, problem, conditions, update, remove }: {
  dark: boolean
  csrfToken: string
  field: DraftField
  types: string[]
  targets: string[]
  object: string
  objects: ObjectSummary[]
  fieldTypes: Manager['fieldTypes']
  drafts?: DraftField[]
  local: string[]
  catalogs: Map<string, string>
  catalogValues: Record<string, Settings[string][]>
  allowPipeline: boolean
  problem?: string
  conditions: Map<string, string>
  update: (patch: Partial<DraftField>) => void
  remove: () => void
}) {
  const { action, b } = useBuilderLabels(dark)
  const options = field.type === 'enum' || field.type === 'multi_enum'
  const entries = options && !field.catalog ? choices(field.options) : []
  const stages = field.pipeline ? entries : []
  const keys = stages.map(option => option.key)
  const captions = Object.fromEntries(stages.map(item => [item.key, item.label]))
  const optionValues = !options ? undefined : field.catalog ? catalogValues[field.catalog] :
    [...new Map(entries.filter(item => item.key && item.label).map(item => [item.key, item])).values()]
  const descriptor = fieldTypes.find(type => type.key === field.type)
  const summary = { key: field.key, open: true, properties: descriptor?.properties }
  const owners = objects.find(o => o.key === field.target)?.fields?.filter(f => {
    const value = relation.safeParse(f.properties?.find(p => p.path === '/relation')?.value).data
    return value?.targets.includes(object) && !value.inverseOf
  }).map(f => f.key) ?? []
  return <article className="grid min-w-0 gap-3 rounded-lg border border-divider bg-surface p-3">
    <div className="flex items-end gap-2">
      <div className="grid min-w-0 flex-1 gap-3 sm:grid-cols-3">
        <TextEntry dark={dark} label={b('fieldName')} value={field.label} change={label => update({ label })} />
        <TextEntry dark={dark} label={b('fieldKey')} description={b('invalidField')} value={field.key}
          change={key => update({ key })} />
        <FieldTypeChoice dark={dark} items={types} value={field.type}
          change={type => update({ type, settings: {}, target: '', targets: [], catalog: '', inverse: '', cascade: false, pipeline: false,
            reopen: false, moves: new Map(), when: '', required: false })} />
      </div>
      <ButtonControl label={b('remove')} appearance={action} iconOnly leading={<IconTrash />} onClick={remove} />
    </div>
    {setting(summary, 'description')?.editable && <TextEntry dark={dark} label={b('description')} required={false}
      value={typeof field.settings.description === 'string' ? field.settings.description : ''}
      change={v => update({ settings: withSetting(field.settings, 'description', v) })} />}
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
    {field.type === 'image' && <Choice dark={dark} label={b('imageMode')} items={['none', 'avatar', 'cover']}
      display={key => b(key === 'none' ? 'plainImage' : key)} value={field.mode} change={mode => update({ mode })} />}
    {options && catalogs.size > 0 && !field.pipeline && <Choice dark={dark} label={b('optionSource')}
      value={field.catalog || '$local'} items={['$local', ...catalogs.keys()]} display={id => catalogs.get(id) ?? b('localOptions')}
      change={id => update({ catalog: id === '$local' ? '' : id, settings: withSetting(field.settings, 'defaultValue', undefined) })} />}
    {options && !field.catalog && <CrmField standalone dark={dark} widthUnits="full" fieldType="long_text" label={b('options')} required>
      {control => <TextareaControl {...control} autoRows={8} placeholder={b('example')} value={field.options}
        onValueChange={options => update({ options })} />}
    </CrmField>}
    <div className="grid items-end gap-2 sm:grid-cols-2">
      {field.type === 'enum' && allowPipeline && !field.catalog && <Toggle dark={dark} label={b('pipeline')} checked={field.pipeline}
        change={pipeline => update({ pipeline, reopen: false, required: false, when: '',
          settings: withSetting(field.settings, 'defaultValue', undefined) })} />}
      {field.pipeline && <Toggle dark={dark} label={b('reopen')} checked={field.reopen} change={reopen => update({ reopen })} />}
      {!generated.has(field.type) && field.type !== 'image' && !field.pipeline && (conditions.size || field.when ?
        <Choice dark={dark} label={b('required')} items={['$no', '$yes', ...conditions.keys()]}
          display={key => key === '$yes' ? b('always') : key === '$no' ? b('optional') : b('if') + ' ' + conditions.get(key)}
          value={field.when || (field.required ? '$yes' : '$no')}
          change={key => update({ required: key === '$yes', when: key.startsWith('$') ? '' : key })} /> :
        <Toggle dark={dark} label={b('required')} checked={field.required} change={required => update({ required })} />)}
    </div>
    {field.pipeline && <p className="text-sm text-muted">{b('pipelineHint')}</p>}
    {field.pipeline && <details>
      <summary className="cursor-pointer text-sm font-semibold">{b('editMoves')}</summary>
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
    </details>}
    {descriptor && <BuilderParameters dark={dark} csrfToken={csrfToken} type={field.type} field={summary} optionValues={optionValues}
      settings={field.settings} update={settings => update({ settings })} object={object} objects={objects}
      fieldTypes={fieldTypes} drafts={drafts} local={local} creating stage={field.pipeline} />}
    {descriptor && <BuilderFieldPreview dark={dark} csrfToken={csrfToken} object={object} name={field.key} descriptor={descriptor}
      settings={{ ...field.settings, label: field.label, required: field.required || field.pipeline,
        ...(optionValues && { options: optionValues }), ...(field.pipeline && keys.length && { defaultValue: keys[0] }) }}
      targets={field.target ? [field.target] : field.targets} />}
    {problem && <Alert dark={dark} tone="error" title={b(problem)} />}
  </article>
}
