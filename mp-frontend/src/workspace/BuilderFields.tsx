import { IconTrash } from '@tabler/icons-react'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { SwitchControl, TextareaControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { choices, destinations, type DraftField } from './builder-model'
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

export function TextEntry({ value, change, ...props }: Entry & { issue?: string; description?: string }) {
  return <CrmField {...props} standalone widthUnits="full" fieldType="text" required>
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

function Toggle({ checked, change, ...props }: {
  dark: boolean; label: string; checked: boolean; change: (checked: boolean) => void
}) {
  return <CrmField {...props} standalone hideLabel widthUnits="full" fieldType="boolean">
    {control => <SwitchControl {...control} checked={checked} onCheckedChange={change}
      appearance={{ ...control.appearance, variant: 'none' }} />}
  </CrmField>
}

export function FieldEditor({ dark, field, types, targets, allowPipeline, problem, conditions, update, remove }: {
  dark: boolean
  field: DraftField
  types: string[]
  targets: string[]
  allowPipeline: boolean
  problem?: string
  conditions: Map<string, string>
  update: (patch: Partial<DraftField>) => void
  remove: () => void
}) {
  const { action, b } = useBuilderLabels(dark)
  const stages = field.pipeline ? choices(field.options) : []
  const keys = stages.map(option => option.key)
  const captions = Object.fromEntries(stages.map(item => [item.key, item.label]))
  const options = field.type === 'enum' || field.type === 'multi_enum'
  return <article className="grid min-w-0 gap-3 rounded-lg border border-divider bg-surface p-3">
    <div className="flex items-end gap-2">
      <div className="grid min-w-0 flex-1 gap-3 sm:grid-cols-3">
        <TextEntry dark={dark} label={b('fieldName')} value={field.label} change={label => update({ label })} />
        <TextEntry dark={dark} label={b('fieldKey')} description={b('invalidField')} value={field.key}
          change={key => update({ key })} />
        <Choice dark={dark} label={b('type')} items={types} display={b} value={field.type}
          change={type => update({ type, target: '', pipeline: false, reopen: false, moves: new Map(), when: '', required: false })} />
      </div>
      <ButtonControl label={b('remove')} appearance={action} iconOnly leading={<IconTrash />} onClick={remove} />
    </div>
    {field.type.startsWith('relation') && <Choice dark={dark} label={b('target')} items={targets} value={field.target}
      change={target => update({ target })} />}
    {field.type === 'image' && <Choice dark={dark} label={b('imageMode')} items={['none', 'avatar', 'cover']}
      display={key => b(key === 'none' ? 'plainImage' : key)} value={field.mode} change={mode => update({ mode })} />}
    {options && <CrmField standalone dark={dark} widthUnits="full" fieldType="long_text" label={b('options')} required>
      {control => <TextareaControl {...control} autoRows={8} placeholder={b('example')} value={field.options}
        onValueChange={options => update({ options })} />}
    </CrmField>}
    <div className="grid items-end gap-2 sm:grid-cols-2">
      {field.type === 'enum' && allowPipeline && <Toggle dark={dark} label={b('pipeline')} checked={field.pipeline}
        change={pipeline => update({ pipeline, reopen: false, required: false, when: '' })} />}
      {field.pipeline && <Toggle dark={dark} label={b('reopen')} checked={field.reopen} change={reopen => update({ reopen })} />}
      {field.type !== 'image' && !field.pipeline && (conditions.size || field.when ?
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
    {problem && <Alert dark={dark} tone="error" title={b(problem)} />}
  </article>
}
