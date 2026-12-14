import { Button } from '@base-ui/react/button'
import { useInfiniteQuery, useMutation } from '@tanstack/react-query'
import { IconClock, IconChevronDown } from '@tabler/icons-react'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { RecordRequestError, request, type RecordProjection, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ActionMenu } from '../ui/ActionMenu'
import { buttonTone } from '../ui/button-preview'
import { Modal } from '../ui/Modal'
import { feedbackLabels, describeIssue } from '../ui/feedback/messages'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { RecordTable } from '../ui/records/RecordTable'
import { options, label, stageWindow } from './schema'
import { arrows, elapsed, paint, pipeline, transitionRecord, type Edge } from './pipeline'
import { usePipelineLabels } from './pipeline-labels'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useLabels } from './runtime'
import { RecordInput } from './RecordInput'

type Props = Screen & { row: RecordProjection; version: number; paused: boolean; refresh: () => void }

export function PipelineStrip(props: Props) {
  const { row, version, dark, schema, csrfToken, paused } = props
  const { t, i18n, action, primary, problem } = useLabels(dark)
  const { t: p } = usePipelineLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const small = { ...action, variant: 'soft', size: 'xs', fontSize: 'xs' } as const
  const path = 'records/' + schema.object + '/' + row.id
  const [history, setHistory] = useState(false)
  const [edge, choose] = useState<Edge>()
  const [values, setValues] = useState<RecordValues>({})
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  const track = useRef<HTMLDivElement>(null)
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
  const state = stages.data?.pages[0]
  useLayoutEffect(() => {
    if (!track.current) return
    const resize = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    resize.observe(track.current)
    return () => resize.disconnect()
  }, [!!state])
  const previous = useRef<{ command: string; key: string }>(undefined)
  const send = useMutation({
    mutationFn: async (target: Edge) => {
      if (!state || state.version !== version || state.modelRevision !== schema.revision) throw new RecordRequestError(409)
      const body = { version: state.version, modelRevision: state.modelRevision, to: target.to, values: edge ? values : {} }
      const command = JSON.stringify(body)
      if (previous.current?.command !== command) previous.current = { command, key: crypto.randomUUID() }
      return transitionRecord(path, csrfToken, body, previous.current.key)
    },
    onSuccess() { choose(undefined); props.refresh() },
    onError(reason) {
      if (reason instanceof RecordRequestError && reason.status === 409 && reason.code !== 'PIPELINE_CAPACITY') props.refresh()
    },
  })
  const reload = <ButtonControl label={t('reload')} appearance={{ ...action, size: 'md' }} disabled={stages.isFetching}
    onClick={() => { props.refresh(); void stages.refetch() }} />
  if (stages.isError && !state) return <div className="flex items-center gap-2">
    <Alert dark={dark} tone="error" title={problem(stages.error)} />{reload}
  </div>
  if (!stages.data || !state || !schema.fields[state.field]) return null
  const field = schema.fields[state.field]
  const choices = options(field)
  const option = (key: string) => choices.find(item => item.key === key)
  const name = (key: string) => option(key)?.label || key
  const visits = stages.data.pages.flatMap(page => page?.history ?? [])
  const order = arrows(state.stage, visits, state.transitions)
  // Incoming history is linear. Unvisited alternatives share one position
  // after the current stage, so no sequence is implied between siblings.
  const current = order.indexOf(state.stage)
  const slots = stageWindow(order.slice(0, current + 2), state.stage, width)
    .map(key => order.indexOf(key) <= current ? [key] : order.slice(current + 1, current + 4))
  const visible = slots.flat()
  const ended = state.kind === 'success' || state.kind === 'failure'
  const stale = state.version !== version || state.modelRevision !== schema.revision
  const locked = paused || send.isPending || stale
  function select(target: Edge) {
    if (locked) return
    send.reset()
    if (!target.required?.length) { send.mutate(target); return }
    setInvalid({})
    setValues({})
    choose(target)
  }
  const commands = (list: Edge[]) => list.map(target => ({
    id: target.to, label: name(target.to), disabled: locked, onClick: () => select(target),
  }))
  const reopen = commands(state.transitions.filter(e => e.kind === 'reopen'))
  const extra = commands(state.transitions.filter(e => e.kind === 'move' && !visible.includes(e.to)))
  const date = new Intl.DateTimeFormat(i18n.locale, { timeZone, dateStyle: 'medium', timeStyle: 'medium' })
  const issues = send.error instanceof RecordRequestError ? send.error.issues : []
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const code = send.error instanceof RecordRequestError ? send.error.code : undefined
  const failure = send.isError && <Alert tone="error" dark={dark}
    title={code === 'PIPELINE_CAPACITY' ? p('capacity') : code === 'PIPELINE_MODEL_CONFLICT' ? p('stale') : problem(send.error)}
    description={issues.map(issue => issue.code === 'pipeline_entry' ? p('entryFailed') :
      issue.code === 'pipeline_exit' ? p('exitFailed') : describeIssue(issue, labels)).join(' ')} />
  return <section aria-label={t('stages')} className="grid gap-2 border-b border-divider p-3">
    {stale && <div className="flex items-center gap-2"><Alert dark={dark} tone="warning" title={p('stale')} />{reload}</div>}
    <div className="flex flex-wrap items-center gap-2">
      <strong className="me-auto truncate text-sm">{label(state.field, field)}</strong>
      {ended ? !!reopen.length && <ActionMenu label={t('reopen')} appearance={action} items={reopen}
        trigger={<ButtonControl label={t('reopen')} trailing={<IconChevronDown />} appearance={small} disabled={locked} />} /> :
        (['cancel', 'complete'] as const).map(kind => {
          const target = state.transitions.find(edge => edge.kind === kind)
          return target && <ButtonControl key={kind} label={name(target.to)} title={t(kind === 'cancel' ? 'reject' : kind)}
            appearance={{ ...small, tone: buttonTone(dark, kind === 'cancel' ? 'red' : 'green') }} disabled={locked} onClick={() => select(target)} />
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
            return <Button key={key} type="button" disabled={locked || !target} aria-current={key === state.stage ? 'step' : undefined}
              title={name(key)} onClick={() => target && select(target)}
              style={{ clipPath: 'polygon(0 0,' + tip + ',0 100%' + notch + ')', ...done && paint(option(key)?.color) }}
              className={'min-h-7.5 min-w-0 flex-1 cursor-pointer truncate px-4 py-1 text-sm ' +
                (index === 0 ? 'rounded-s-md ' : '') + (end ? 'rounded-e-md ' : '') +
                'motion-safe:transition-colors enabled:hover:brightness-90 focus-visible:inset-ring-2 disabled:cursor-default aria-[current=step]:font-semibold ' +
                (done ? 'bg-accent text-white' : 'bg-muted/10 text-muted enabled:hover:bg-accent/20 enabled:hover:text-content')}>
              {name(key)}
            </Button>
          })}
          </div>)}
        </div>}
      {!ended && !!extra.length && <ActionMenu appearance={action} items={extra} label={t('transitions')} />}
    </div>
    {!edge && failure}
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
    {edge && <Modal open onClose={() => { if (!send.isPending) choose(undefined) }} title={name(edge.to)}>
      <FieldSet usage="admin"><div className="grid w-96 max-w-full gap-3 p-3">
        <h2 className="font-semibold">{name(edge.to)}</h2>
        <fieldset className="grid min-w-0 gap-3" disabled={send.isPending}>
          {edge.required?.map(key => {
            const issue = issues.find(item => item.field === key && (!item.id || item.id === row.id))
            return schema.fields[key] && <RecordInput key={key} name={key} mode="transition" row={row}
              issue={invalid[key] ?? (issue && describeIssue(issue, labels))}
              field={schema.fields[key]} csrfToken={csrfToken} dark={dark}
              onChange={patch => { send.reset(); setValues(prev => ({ ...prev, ...patch })) }}
              onInvalid={(k, v) => setInvalid(prev => ({ ...prev, [k]: v }))} />
          })}
        </fieldset>
        {failure}
        <ButtonControl label={t('move')} appearance={{ ...primary, size: 'md' }} disabled={locked || Object.values(invalid).some(Boolean)}
          onClick={() => send.mutate(edge)} />
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={send.isPending} onClick={() => choose(undefined)} />
      </div></FieldSet>
    </Modal>}
  </section>
}
