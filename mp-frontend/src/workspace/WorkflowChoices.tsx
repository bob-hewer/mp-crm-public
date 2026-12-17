import { useLingui } from '@lingui/react'
import { CatalogIcon } from '../ui/CatalogIcon'
import { ComboboxControl, SelectControl } from '../ui/ChoiceControls'
import type { FieldControl } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { useInputLabels } from './input-labels'
import { options, type FieldInfo, type Schema } from './schema'
import type { Binding } from './workflow-model'

export type Choices = ReturnType<typeof options>

export function workflowChoices(field: FieldInfo) {
  const kind = field.component ?? field.type
  if (kind === 'enum' || kind === 'multi_enum') return options(field)
}

export function workflowStages(schema?: Schema) {
  const stages = new Map<string, Choices[number]>()
  for (const graph of schema?.pipelines ?? []) {
    const field = schema?.fields[graph.field]
    if (!field) continue
    const byKey = new Map(options(field).map(option => [option.key, option]))
    for (const key of graph.stages) {
      const option = byKey.get(key)
      if (option) stages.set(key, option)
    }
  }
  return [...stages.values()]
}

function selected(value?: Binding): string[] {
  if (!value) return []
  if ('literal' in value) return value.literal ? [value.literal] : []
  if ('json' in value && value.json) {
    try {
      const items: unknown = JSON.parse(value.json)
      if (Array.isArray(items)) return items.filter((item): item is string => typeof item === 'string')
    } catch { /* An incomplete draft has no selected options. */ }
  }
  return []
}

// Keep saved keys in the draft even if the current catalog no longer
// offers them. Only an explicit change replaces a stored selection.
export function WorkflowChoices({ control, choices, multiple, value, change }: {
  control: FieldControl; choices: Choices; multiple?: boolean; value?: Binding; change: (next: Binding) => void
}) {
  const { t } = useInputLabels()
  const { i18n } = useLingui()
  const values = selected(value)
  const byKey = new Map(choices.map(option => [option.key, option]))
  const items = choices.filter(option => option.active).map(option => option.key)
  const itemLabels = Object.fromEntries(choices.map(item => [item.key, item.label]))
  for (const key of values) {
    if (!byKey.has(key)) itemLabels[key] = i18n._('workflows.valueUnavailable')
  }
  const props = { ...control, items, emptyLabel: t('empty'), placeholder: i18n._('flow.choose') }
  if (multiple) return <MultiChoiceControl {...props} itemLabels={itemLabels} width="full" removeLabel={t('remove')}
    leading={key => {
      const icon = byKey.get(key)?.icon
      return icon && <CatalogIcon name={icon} />
    }}
    accent={key => byKey.get(key)?.color} value={values} onValueChange={keys => change({ json: JSON.stringify(keys) })} />
  const single = { ...props, value: values[0] ?? null, onValueChange: (key: string | null) => change({ literal: key ?? '' }) }
  if (items.length > 10) return <ComboboxControl {...single} itemToStringLabel={key => itemLabels[key]} />
  return <SelectControl {...single} itemLabels={itemLabels} />
}
