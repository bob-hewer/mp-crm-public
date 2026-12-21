import { ColorIconField } from '../ui/ColorIconField'
import { CardSection } from '../ui/card/CardSection'
import { buttonIcon, LaunchButton } from './WorkflowButton'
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
  const color = value.color === 'slate' ? 'secondary' : value.color ?? 'blue'
  const icon = buttonIcon(value)
  return <CardSection title={w('appearance')} dark={dark} expanded={expanded}>
    <div className="@container/button grid min-w-0 gap-2.5 pt-1.25">
      <div className="flex min-w-0 items-end gap-2.5">
        <Entry dark={dark} label={w('buttonLabel')} value={value.label ?? ''} maxLength={120}
          change={label => set({ label: label || undefined })} />
        <ColorIconField dark={dark} label={w('colorIcon')} color={color} icon={icon}
          onChange={next => set({
            color: next.icon !== icon ? value.color : buttonSchema.shape.color.parse(next.color),
            icon: next.icon, hideIcon: !next.icon || undefined, iconOnly: next.icon ? value.iconOnly : undefined,
          })} />
      </div>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_7rem] items-end gap-2.5 @min-[420px]/button:grid-cols-[minmax(0,1fr)_auto_7rem]">
        <Choice dark={dark} label={w('variant')} items={variants.options} display={key => w(key === 'link' ? 'linkStyle' : key)}
          value={value.variant ?? 'outline'} change={key => set({ variant: variants.parse(key) })} />
        <div className="row-start-2 @min-[420px]/button:row-start-auto">
          <Toggle dark={dark} label={w('iconOnly')} disabled={!icon} value={!!value.iconOnly} change={iconOnly => set({ iconOnly })} />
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
