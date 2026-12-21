import { ColorIconField } from '../ui/ColorIconField'
import { buttonTone } from '../ui/button-preview'
import { color } from '../ui/order-theme'
import { CardSection } from '../ui/card/CardSection'
import { ActionIcon, buttonIcon, LaunchButton } from './WorkflowButton'
import { CrmField } from '../ui/CrmField'
import { NumberControl } from '../ui/ValueControls'
import { Choice } from './BuilderFields'
import { Entry, Toggle, useWorkflowLabels, type Editable } from './WorkflowFields'
import { buttonSchema, type WorkflowButton } from './workflow-model'

export function ButtonSettings({ dark, fallback, value, change, expanded }: Editable<WorkflowButton> & {
  dark: boolean; fallback: string; expanded?: boolean
}) {
  const { w } = useWorkflowLabels(dark)
  const set = (patch: WorkflowButton) => change({ ...value, ...patch })
  const variants = buttonSchema.shape.variant.unwrap()
  const icons = buttonSchema.shape.icon.unwrap()
  const colors = buttonSchema.shape.color.unwrap()
  return <CardSection title={w('appearance')} dark={dark} expanded={expanded}>
    <div className="@container/button grid min-w-0 gap-2.5 pt-1.25">
      <div className="flex min-w-0 items-end gap-2.5">
        <Entry dark={dark} label={w('buttonLabel')} value={value.label ?? ''} maxLength={120}
          change={label => set({ label: label || undefined })} />
        <ColorIconField dark={dark} label={w('colorIcon')} color={value.color ?? 'blue'} icon={buttonIcon(value)}
          colors={colors.options.map(name => ({ name, label: w('color.' + name), accent: color(buttonTone(dark, name)) }))}
          icons={icons.options.map(name => ({ name, label: w('icon.' + name), glyph: <ActionIcon button={{ icon: name }} /> }))}
          onChange={next => set({ icon: icons.parse(next.icon), color: colors.parse(next.color) })} />
      </div>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_7rem] items-end gap-2.5 @min-[420px]/button:grid-cols-[minmax(0,1fr)_auto_7rem]">
        <Choice dark={dark} label={w('variant')} items={variants.options} display={key => w(key === 'link' ? 'linkStyle' : key)}
          value={value.variant ?? 'outline'} change={key => set({ variant: variants.parse(key) })} />
        <div className="row-start-2 @min-[420px]/button:row-start-auto">
          <Toggle dark={dark} label={w('iconOnly')} value={!!value.iconOnly} change={iconOnly => set({ iconOnly })} />
        </div>
        <CrmField standalone dark={dark} fieldType="integer" widthUnits="full" label={w('position')}>
          {control => <NumberControl {...control} min={-100} max={100} value={value.position ?? 0}
            decrease={w('decrease')} increase={w('increase')} onValueChange={position => set({ position: position ?? 0 })} />}
        </CrmField>
      </div>
      <Choice dark={dark} label={w('buttonPlacement')} items={['toolbar', 'menu']}
        value={value.placement ?? 'toolbar'} display={key => w(key === 'menu' ? 'menuPlacement' : 'toolbarPlacement')}
        change={key => set({ placement: buttonSchema.shape.placement.parse(key) })} />
      <div role="group" aria-label={w('preview')} className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted">{w('preview')} · {w('position')} · {value.position ?? 0}</span>
        <div className="max-w-full overflow-x-auto">
          <LaunchButton dark={dark} button={value} label={fallback} />
        </div>
      </div>
    </div>
  </CardSection>
}
