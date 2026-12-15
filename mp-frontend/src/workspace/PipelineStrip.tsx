import { Button } from '@base-ui/react/button'
import { useInfiniteQuery, useMutation } from '@tanstack/react-query'
import { IconClock, IconChevronDown } from '@tabler/icons-react'
import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react'
import { RecordRequestError, request, type RecordProjection, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ActionMenu } from '../ui/ActionMenu'
import { Hint } from '../ui/Hint'
import { buttonTone } from '../ui/button-preview'
import { Modal } from '../ui/Modal'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { options, label, stageWindow } from './schema'
import { arrows, elapsed, paint, pipeline, transitionRecord, type Edge } from './pipeline'
import { usePipelineLabels } from './pipeline-labels'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useLabels } from './runtime'
import { useCardDisplay } from './useCardRelations'
import { TransitionDialog, TransitionFailure } from './TransitionDialog'

type Props = Screen & { row: RecordProjection; version: number; paused: boolean; refresh: () => void }

export function PipelineStrip(props: Props) {
  const { row, version, dark, schema, csrfToken, paused } = props
  const { t, i18n, action, problem } = useLabels(dark)
  const { t: p } = usePipelineLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const small = { ...action, variant: 'soft', size: 'xs', fontSize: 'xs' } as const
  const path = 'records/' + schema.object + '/' + row.id
  const [history, setHistory] = useState(false)
  const [edge, choose] = useState<Edge>()
  const [width, setWidth] = useState(640)
  const stages = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'pipeline', path, version, schema.revision], initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => {
      try {
        const page = pipeline.parse(await request(path + '/pipeline' + (pageParam ? '?before=' + pageParam : ''), { method: 'GET' }, signal))
        if (pageParam && (page.version !== version || page.modelRevision !== schema.revision)) throw new RecordRequestError(409)
        return page
      } catch (reason) {
        if (reason instanceof RecordRequestError && [403, 404].includes(reason.status)) return null
        throw reason
      }
    },
    getNextPageParam: page => page?.nextBefore,
  })
  const pages = useCardDisplay([path, schema.revision], stages.isError && !stages.isFetchNextPageError
    ? undefined : stages.data?.pages, stages.isPending)
  const state = pages?.[0]
  // A transition can temporarily remove the strip while the previous
  // response is still cached. Follow the mounted track across that gap.
  const track = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    const resize = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setWidth(entry.contentRect.width)
    })
    resize.observe(node)
    return () => resize.disconnect()
  }, [])
  const previous = useRef<{ command: string; key: string }>(undefined)
  const send = useMutation({
    mutationFn: async ({ target, values = {} }: { target: Edge; values?: RecordValues }) => {
      if (!state || state.version !== version || state.modelRevision !== schema.revision) throw new RecordRequestError(409)
      const body = { version: state.version, modelRevision: state.modelRevision, to: target.to, values }
      const command = JSON.stringify(body)
      if (previous.current?.command !== command) previous.current = { command, key: crypto.randomUUID() }
      return transitionRecord(path, csrfToken, body, previous.current.key)
    },
    onSuccess() { choose(undefined); props.refresh() },
    onError(reason) {
      if (reason instanceof RecordRequestError && reason.status === 409 && reason.code !== 'PIPELINE_CAPACITY') props.refresh()
    },
  })
  // Dialogs and retry keys belong to a specific transition source version.
  useLayoutEffect(() => {
    setHistory(false)
    choose(undefined)
    previous.current = undefined
    send.reset()
  }, [path, version, schema.revision, send.reset])
  const reload = <ButtonControl label={t('reload')} appearance={{ ...action, size: 'md' }} disabled={stages.isFetching}
    onClick={() => { props.refresh(); void stages.refetch() }} />
  if (stages.isError && !state) return <div className="flex items-center gap-2">
    <Alert dark={dark} tone="error" title={problem(stages.error)} />{reload}
  </div>
  if (!pages || !state || !schema.fields[state.field] || row.ruleStates?.[state.field]?.visible === false) return null
  if (stages.isPending && (state.modelRevision !== schema.revision || row.values[state.field] !== state.stage)) return null
  const field = schema.fields[state.field]
  const choices = options(field)
  const option = (key: string) => choices.find(item => item.key === key)
  const name = (key: string) => option(key)?.label || key
  const visits = pages.flatMap(page => page?.history ?? [])
  const order = arrows(state.stage, visits, state.transitions)
  // Incoming history is linear. Unvisited alternatives share one position
  // after the current stage, so no sequence is implied between siblings.
  const current = order.indexOf(state.stage)
  const slots = stageWindow(order.slice(0, current + 2), state.stage, width)
    .map(key => order.indexOf(key) <= current ? [key] : order.slice(current + 1, current + 4))
  const visible = slots.flat()
  const ended = state.kind === 'success' || state.kind === 'failure'
  const stale = !stages.isPending && (state.version !== version || state.modelRevision !== schema.revision)
  const latest = state.history[0]
  const visit = !stale && latest?.stage === state.stage && !latest.exitedAt ? latest : undefined
  const locked = paused || send.isPending || stale
  function select(target: Edge) {
    if (locked || stages.isPending) return
    send.reset()
    if (!target.required?.length) { send.mutate({ target }); return }
    choose(target)
  }
  const commands = (list: Edge[]) => list.map(target => ({
    id: target.to, label: name(target.to), disabled: locked, onClick: () => select(target),
  }))
  const reopen = commands(state.transitions.filter(e => e.kind === 'reopen'))
  const extra = commands(state.transitions.filter(e => e.kind === 'move' && !visible.includes(e.to)))
  const date = new Intl.DateTimeFormat(i18n.locale, { timeZone, dateStyle: 'medium', timeStyle: 'medium' })
  return <section aria-label={t('stages')} className="grid gap-2 border-b border-divider p-3" inert={stages.isPending}>
    {stale && <div className="flex items-center gap-2"><Alert dark={dark} tone="warning" title={p('stale')} />{reload}</div>}
    <div className="flex flex-wrap items-center gap-2">
      <div className="me-auto flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <strong className="truncate text-sm">{[schema.pipelines?.find(item => item.key === state.pipeline)?.label, label(state.field, field)].filter(Boolean).join(' · ')}</strong>
        {visit && <div className="flex flex-wrap gap-x-3 text-xs text-muted">
          <span>{t('entered')} <time dateTime={visit.enteredAt}>{date.format(new Date(visit.enteredAt))}</time></span>
          <span>{t('elapsed')} <span className="tabular-nums">{elapsed(visit.durationSeconds)}</span></span>
        </div>}
      </div>
      {ended ? !!reopen.length && <ActionMenu label={t('reopen')} appearance={action} items={reopen}
        trigger={<ButtonControl label={t('reopen')} trailing={<IconChevronDown />} appearance={small} disabled={locked} />} /> :
        (['cancel', 'complete'] as const).map(kind => {
          const target = state.transitions.find(edge => edge.kind === kind)
          return target && <Hint key={kind} content={t(kind === 'cancel' ? 'reject' : kind)} trigger={
            <ButtonControl label={name(target.to)} appearance={{ ...small, tone: buttonTone(dark, kind === 'cancel' ? 'red' : 'green') }}
              disabled={locked} onClick={() => select(target)} />
          } />
        })}
    </div>
    <div className="flex min-w-0 items-center gap-1" ref={track}>
      <ButtonControl label={t('visits')} iconOnly leading={<IconClock />} appearance={action} onClick={() => setHistory(true)} />
      {ended ? <strong role="status" className="flex-1 rounded-md bg-elevated p-1 text-center text-sm" style={paint(option(state.stage)?.color)}>
        {name(state.stage)}</strong> :
        <div className="flex min-w-0 flex-1">
          {slots.map((keys, index) => <div key={keys[0]} className="grid min-w-0 flex-1 auto-rows-fr gap-0.5">
          {keys.map(key => {
            const target = state.transitions.find(edge => edge.kind === 'move' && edge.to === key)
            const done = order.indexOf(key) <= current
            const end = index === slots.length - 1
            const tip = end ? '100% 0,100% 100%' : 'calc(100% - 6px) 0,100% 50%,calc(100% - 6px) 100%'
            const notch = index ? ',6px 50%' : ''
            return <Hint key={key} content={name(key)} trigger={<Button type="button" disabled={locked || !target}
              aria-current={key === state.stage ? 'step' : undefined} onClick={() => target && select(target)}
              style={{ clipPath: 'polygon(0 0,' + tip + ',0 100%' + notch + ')', ...done && paint(option(key)?.color) }}
              className={'min-h-7.5 min-w-0 flex-1 cursor-pointer truncate px-4 py-1 text-sm ' +
                (index === 0 ? 'rounded-s-md ' : '') + (end ? 'rounded-e-md ' : '') +
                'motion-safe:transition-colors enabled:hover:brightness-90 focus-visible:inset-ring-2 disabled:cursor-default aria-[current=step]:font-semibold ' +
                (done ? 'bg-accent text-white' : 'bg-muted/10 text-muted enabled:hover:bg-accent/20 enabled:hover:text-content')}>
              {name(key)}
            </Button>} />
          })}
          </div>)}
        </div>}
      {!ended && !!extra.length && <ActionMenu appearance={action} items={extra} label={t('transitions')} />}
    </div>
    {!edge && <TransitionFailure dark={dark} error={send.error} />}
    <Modal open={history} onClose={() => setHistory(false)} title={t('visits')}>
      <div className="grid w-3xl max-w-full gap-3 p-3">
        <h2 className="font-semibold">{t('visits')}</h2>
        <RecordTable data={visits.map((visit, index) => ({ ...visit, index }))} label={t('visits')} emptyLabel={t('emptyVisits')}
          rowId={row => String(row.index)} columns={[
            { id: 'stage', header: t('stage'), accessorFn: v => name(v.stage) },
            { id: 'in', header: t('entered'), accessorFn: v => date.format(new Date(v.enteredAt)) },
            { id: 'out', header: t('exited'), accessorFn: v => v.exitedAt ? date.format(new Date(v.exitedAt)) : t('active') },
            { id: 'elapsed', header: t('elapsed'), accessorFn: v => elapsed(v.durationSeconds) },
          ]} />
        {stages.isFetchNextPageError && <Alert dark={dark} tone="error" title={problem(stages.error)} />}
        {stages.hasNextPage && <ButtonControl label={t('more')} appearance={{ ...action, size: 'md' }} disabled={stages.isFetching}
          onClick={() => void stages.fetchNextPage()} />}
        <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={() => setHistory(false)} />
      </div>
    </Modal>
    {edge && <TransitionDialog {...props} edge={edge} title={name(edge.to)} pending={send.isPending} locked={locked}
      error={send.error} clear={send.reset} close={() => choose(undefined)} submit={values => send.mutate({ target: edge, values })} />}
  </section>
}
