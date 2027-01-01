import { Button } from '@base-ui/react/button'
import { IconChevronDown, IconHistory, IconRoute } from '@tabler/icons-react'
import { Fragment, useCallback, useLayoutEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { ButtonControl, dialogSecondary } from '../ActionControls'
import { ActionMenu } from '../ActionMenu'
import { tagDefaults } from '../Tag'
import { Hint } from '../Hint'
import { Modal } from '../Modal'
import { buttonTone } from '../button-preview'
import { paint } from '../catalog-colors'
import { defaultAppearance } from '../control-appearance'
import { RecordTable } from '../records/RecordTable'
import { arrows, elapsed, stageWindow, type StageAction, type StageGraph } from './card-stages'

export const stageStripClass = 'grid min-w-0 gap-1 px-inset-md pb-1'

export type StageVisit = { stage: string; enteredAt: string; exitedAt?: string; durationSeconds: number }
type Caption = 'complete' | 'cancel' | 'reopen' | 'visits' | 'transitions' | 'emptyVisits' | 'stage' |
  'entered' | 'exited' | 'active' | 'elapsed' | 'close'

type Props<T extends StageAction> = {
  dark: boolean
  t: (key: Caption) => string
  locale: string
  graph?: StageGraph
  choices: { key: string; label: string; color?: string }[]
  stage: string
  kind: 'start' | 'normal' | 'success' | 'failure'
  transitions: T[]
  select?: (action: T) => void
  history?: { key: string; visits: StageVisit[]; timeZone?: string; footer?: ReactNode }
}

export function CardStages<T extends StageAction>({ dark, t, locale, graph, choices, stage, kind, transitions, select, history }: Props<T>) {
  const action = { ...defaultAppearance, dark, size: 'sm', variant: 'ghost', tone: 'content' } as const
  const small = { ...action, radius: tagDefaults.radius, variant: 'soft', size: 'xs', fontSize: 'xs' } as const
  const [width, setWidth] = useState(640)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => setOpen(false), [history?.key])
  const track = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    const resize = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setWidth(entry.contentRect.width)
    })
    resize.observe(node)
    return () => resize.disconnect()
  }, [])
  const option = (key: string) => choices.find(item => item.key === key)
  const name = (key: string) => option(key)?.label || key
  const order = arrows(stage, graph, transitions)
  // Forward destinations share one position, so siblings never imply a sequence.
  const current = order.indexOf(stage)
  const slots = stageWindow(order.slice(0, current + 2), stage, width)
    .map(key => order.indexOf(key) <= current ? [key] : order.slice(current + 1, current + 4))
  const visible = slots.flat()
  const ended = kind === 'success' || kind === 'failure'
  const locked = !select
  const commands = (list: T[]) => list.map(target => ({
    id: target.to, label: name(target.to), disabled: locked, onClick: () => select?.(target),
  }))
  const reopen = commands(transitions.filter(e => e.kind === 'reopen'))
  const moves = new Map(transitions.filter(e => e.kind === 'move').map(edge => [edge.to, edge]))
  const extra = commands(order.flatMap(key => {
    const target = moves.get(key)
    return target && !visible.includes(key) ? [target] : []
  }))
  const date = new Intl.DateTimeFormat(locale, { timeZone: history?.timeZone, dateStyle: 'medium', timeStyle: 'medium' })
  return <>
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
      <ButtonControl label={t('visits')} iconOnly leading={<IconHistory />} className="me-auto"
        appearance={{ ...small, variant: 'ghost' }} disabled={!history} onClick={() => setOpen(true)} />
      {ended ? !!reopen.length && <ActionMenu label={t('reopen')} appearance={action} items={reopen}
        trigger={<ButtonControl label={t('reopen')} trailing={<IconChevronDown />} appearance={small} disabled={locked} />} /> :
        (['cancel', 'complete'] as const).map(kind => {
          const target = transitions.find(edge => edge.kind === kind)
          const label = kind === 'cancel' ? graph?.cancelLabel : graph?.completeLabel
          return target && <ButtonControl key={kind} label={label || t(kind)} className="max-w-full overflow-hidden"
            appearance={{ ...small, tone: buttonTone(dark, kind === 'cancel' ? 'red' : 'green') }}
            disabled={locked} onClick={() => select?.(target)} />
        })}
    </div>
    <div className="flex min-w-0 items-center gap-2" ref={track}>
      {ended ? <strong role="status" className="h-7.5 min-w-0 flex-1 truncate rounded-md px-5 py-1.25 text-center text-[13px]/5 font-semibold"
        style={paint(option(stage)?.color) ?? paint(kind === 'success' ? '#16a34a' : '#e11d48')}>
        {name(stage)}</strong> :
        <div className="flex min-w-0 flex-1 items-center">
          {slots.map((keys, index) => <Fragment key={keys[0]}>
            {keys.length > 1 && <Fork count={keys.length} />}
            <div className="grid min-w-0 flex-1 gap-0.5">
              {keys.map(key => {
                const target = moves.get(key)
                const done = order.indexOf(key) <= current
                const color = paint(option(key)?.color)
                const end = index === slots.length - 1
                const tip = end ? '100% 0,100% 100%' : 'calc(100% - 6px) 0,100% 50%,calc(100% - 6px) 100%'
                const notch = index ? ',6px 50%' : ''
                return <Hint key={key} content={name(key)} trigger={<Button type="button" disabled={locked || !target}
                  aria-current={key === stage ? 'step' : undefined} onClick={() => target && select?.(target)}
                  style={{
                    clipPath: 'polygon(0 0,' + tip + ',0 100%' + notch + ')',
                    '--stage-color': color?.backgroundColor ?? 'var(--color-accent)',
                    '--stage-ink': color?.color ?? 'white',
                  } as CSSProperties}
                  className={'h-7.5 min-w-0 cursor-pointer truncate px-4 py-1.25 text-[13px]/5 font-medium ' +
                    (index === 0 ? 'rounded-s-md ' : '') + (end ? 'rounded-e-md ' : '') +
                    'motion-safe:transition-colors focus-visible:inset-ring-2 disabled:cursor-default aria-[current=step]:font-semibold ' +
                    (done ? 'bg-(--stage-color) text-(--stage-ink) enabled:hover:brightness-95' :
                      'bg-muted/12 text-muted enabled:hover:bg-(--stage-color)/28 enabled:hover:text-content')}>
                  {name(key)}
                </Button>} />
              })}
            </div>
          </Fragment>)}
        </div>}
      {!ended && !!extra.length && <ActionMenu appearance={action} items={extra} label={t('transitions')}
        trigger={<ButtonControl label={t('transitions')} iconOnly leading={<IconRoute />} appearance={action} />} />}
    </div>
    {history && <Modal open={open} onClose={() => setOpen(false)} title={t('visits')}>
      <div className="grid w-3xl max-w-full gap-3 p-3">
        <h2 className="font-semibold">{t('visits')}</h2>
        <RecordTable data={history.visits.map((visit, index) => ({ ...visit, index }))} label={t('visits')} emptyLabel={t('emptyVisits')}
          rowId={row => String(row.index)} columns={[
            { id: 'stage', header: t('stage'), accessorFn: v => name(v.stage) },
            { id: 'in', header: t('entered'), accessorFn: v => date.format(new Date(v.enteredAt)),
              cell: ({ row }) => <time dateTime={row.original.enteredAt}>{date.format(new Date(row.original.enteredAt))}</time> },
            { id: 'out', header: t('exited'), accessorFn: v => v.exitedAt ? date.format(new Date(v.exitedAt)) : t('active') },
            { id: 'elapsed', header: t('elapsed'), accessorFn: v => elapsed(v.durationSeconds) },
          ]} />
        {history.footer}
        <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={() => setOpen(false)} />
      </div>
    </Modal>}
  </>
}

// A fork connects the tip of a single-height arrow to two or three siblings.
// Each row is 30 px high with a 2 px gap, including on narrow cards.
function Fork({ count }: { count: number }) {
  const height = count * 32 - 2
  const center = height / 2
  return <svg aria-hidden width="24" height={height} viewBox={'0 0 24 ' + height}
    className="shrink-0 text-muted/45" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    {Array.from({ length: count }, (_, index) => {
      const y = index * 32 + 15
      return <path key={index} d={`M3 ${center} C15 ${center} 10 ${y} 23 ${y}`} />
    })}
  </svg>
}
