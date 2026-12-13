import { Field } from '@base-ui/react/field'
import { Tabs } from '@base-ui/react/tabs'
import type { ReactNode } from 'react'
import { ButtonControl } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { defaultAppearance, type ControlAppearance } from './control-appearance'
import type { Tone } from './order-theme'

export type RelationObject = { key: string; label: string; palette: Tone['palette'] }
export type RelationObjects = {
  objects: readonly RelationObject[]
  objectLabel: string
  allLabel: string
  locale: string
}

type Filter = {
  config: RelationObjects
  value: string
  onChange: (object: string) => void
}

// Object keys are the values everywhere. Only the UI uses an empty filter for All.
function choices(config: RelationObjects, includeAll: boolean) {
  return includeAll ? [{ key: '', label: config.allLabel }, ...config.objects] : config.objects
}

type ObjectSelectProps = Omit<Filter, 'onChange'> & {
  appearance: ControlAppearance
  concrete?: boolean
} & ({ locked: true; onChange?: never } | { locked?: boolean; onChange: Filter['onChange'] })

export function RelationObjectSelect({ config, value, onChange, appearance, concrete = false, locked = false }: ObjectSelectProps) {
  const options = choices(config, !concrete)
  return (
    <Field.Root className="flex min-w-0 items-stretch">
      <SelectControl appearance={appearance} width={concrete ? 'full' : 'auto'} label={config.objectLabel} emptyLabel={config.objectLabel}
        disabled={locked} arrow={locked ? 'none' : undefined}
        triggerClassName={locked ? 'data-disabled:cursor-default!' : undefined}
        items={options.map(item => item.key)} itemLabels={Object.fromEntries(options.map(item => [item.key, item.label]))}
        placeholder={concrete ? config.objectLabel : config.allLabel} value={concrete && !value ? null : value}
        onValueChange={key => onChange?.(key ?? '')} />
    </Field.Root>
  )
}

export function RelationObjectTabs({ config, value, onChange, dark, children }: Filter & {
  dark: boolean
  children: ReactNode
}) {
  const options = choices(config, true)
  const { border, radius } = defaultAppearance
  return (
    <Tabs.Root value={value} onValueChange={key => { if (typeof key === 'string') onChange(key) }}
      className="flex min-h-0 flex-1 flex-col gap-1.25">
      <Tabs.List aria-label={config.objectLabel} activateOnFocus className="flex shrink-0 gap-1.25 overflow-x-auto">
        {options.map(({ key, label }) => (
          <Tabs.Tab key={key} value={key} render={<ButtonControl label={label} className="shrink-0"
            appearance={{ dark, border, radius, tone: value === key ? 'accent' : 'content', variant: value === key ? 'soft' : 'ghost' }} />} />
        ))}
      </Tabs.List>
      {options.map(({ key }) => (
        <Tabs.Panel key={key} value={key} className="flex min-h-0 flex-1 flex-col outline-none">
          {value === key && children}
        </Tabs.Panel>
      ))}
    </Tabs.Root>
  )
}
