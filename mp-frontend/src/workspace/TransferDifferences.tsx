import { IconChevronDown, IconChevronRight } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { SettingsDialog } from '../ui/SettingsDialog'
import { useBuilderLabels } from './BuilderFields'
import type { Choices, Difference, Review } from './builder-transfer'

type TreeProps = {
  dark: boolean
  nodes: Difference[]
  choices: Choices
  change: (next: Choices) => void
}

function DifferenceList({ nodes, choices, change, dark, inherited }: TreeProps & { inherited: Choices[string] }) {
  const { b, t, primary, action } = useBuilderLabels(dark)
  const [open, expand] = useState<Record<string, boolean>>({})
  const [limit, show] = useState(50)
  return <ul>
    {nodes.slice(0, limit).map(({ path, label, kind, children }) => {
      const title = b('diff.' + kind) + ' · ' + label
      const active = choices[path] ?? inherited
      return <li key={path}>
        <div className="flex flex-wrap items-center gap-2 py-1">
          <div className="flex min-w-0 flex-1 basis-48 items-center gap-1">
            {!!children?.length && <ButtonControl appearance={{ ...action, variant: 'ghost' }} iconOnly
              leading={open[path] ? <IconChevronDown /> : <IconChevronRight />} aria-expanded={!!open[path]}
              label={b(open[path] ? 'diff.collapse' : 'diff.expand') + ' · ' + title}
              onClick={() => expand({ ...open, [path]: !open[path] })} />}
            <span className="wrap-anywhere">{title}</span>
          </div>
          <div className="ml-auto flex gap-1" role="group" aria-label={title}>
            {(['keep', 'replace'] as const).map(choice => <ButtonControl key={choice} label={b('diff.' + choice)}
              aria-pressed={active === choice} appearance={active === choice ? primary : action}
              onClick={() => change({ ...choices, [path]: choice })} />)}
          </div>
        </div>
        {children && open[path] && <div className="border-l border-current/20 pl-3">
          <DifferenceList dark={dark} choices={choices} inherited={active} nodes={children} change={change} />
        </div>}
      </li>
    })}
    {nodes.length > limit && <li><ButtonControl label={t('more')} appearance={action} onClick={() => show(limit + 50)} /></li>}
  </ul>
}

function DifferenceDialog({ dark, nodes, choices, change, close }: TreeProps & { close: () => void }) {
  const { b, t, primary, action } = useBuilderLabels(dark)
  const [draft, edit] = useState(choices)
  return <SettingsDialog dark={dark} wide title={b('differences')} cancelLabel={t('cancel')} onClose={close}
    actions={<ButtonControl label={b('applyChoices')} appearance={primary} onClick={() => change(draft)} />}>
    <p className="text-muted">{b('differenceHint')}</p>
    <DifferenceList dark={dark} nodes={nodes} choices={draft} inherited="replace" change={edit} />
    {Object.keys(draft).length > 0 && <div>
      <ButtonControl label={b('diff.reset')} appearance={action} onClick={() => edit({})} />
    </div>}
  </SettingsDialog>
}

export function TransferDifferences({ disabled, ...props }: TreeProps & { disabled?: boolean }) {
  const { b, action } = useBuilderLabels(props.dark)
  const [open, show] = useState(false)
  if (!props.nodes.length) return null
  return <>
    <ButtonControl label={b('differences')} appearance={action} disabled={disabled} onClick={() => show(true)} />
    {open && <DifferenceDialog {...props} close={() => show(false)} change={next => { show(false); props.change(next) }} />}
  </>
}

function LossDetails({ dark, title, items }: { dark: boolean; title: string; items: string[] }) {
  const [limit, show] = useState(50)
  const { t, action } = useBuilderLabels(dark)
  if (!items.length) return null
  return <details className="wrap-anywhere">
    <summary className="cursor-pointer font-semibold">{title} · {items.length}</summary>
    <ul className="pl-5 text-sm">{items.slice(0, limit).map(item => <li key={item}>{item}</li>)}</ul>
    {items.length > limit && <ButtonControl label={t('more')} appearance={action} onClick={() => show(limit + 50)} />}
  </details>
}

export function TransferLosses({ dark, losses }: { dark: boolean; losses: NonNullable<Review['losses']> }) {
  const { b } = useBuilderLabels(dark)
  return <>
    <LossDetails dark={dark} title={b('systemObjects')} items={losses.objects} />
    <LossDetails dark={dark} title={b('systemFields')} items={losses.fields} />
    <LossDetails dark={dark} title={b('systemRecords')} items={Object.entries(losses.records)
      .flatMap(([object, ids]) => ids.map(id => object + ' · ' + id))} />
  </>
}
