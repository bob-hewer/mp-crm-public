import { useInfiniteQuery, useMutation } from '@tanstack/react-query'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { RecordRequestError, request, type RecordProjection, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CardStages, stageStripClass } from '../ui/card/CardStages'
import { Alert } from '../ui/feedback/Feedback'
import { options, type Schema } from './schema'
import { canSupplyFields, missingFields, targetInputs, targetRow, pipeline, transitionRecord, type Edge } from './pipeline'
import { usePipelineLabels } from './pipeline-labels'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useLabels } from './runtime'
import { useCardDisplay } from './useCardRelations'
import { TransitionDialog, TransitionFailure } from './TransitionDialog'

type PipelineChoice = NonNullable<Schema['pipelines']>[number]

// Drafts have neither a record version nor a transition endpoint.
// The selected graph owns the start, even before its value exists in the draft.
export function DraftPipelineStrip({ dark, schema, graph }: Pick<Screen, 'dark' | 'schema'> & { graph: PipelineChoice }) {
  const { t, i18n } = useLabels(dark)
  const transitions = (graph.startActions ?? []).map((to): Edge => ({
    from: graph.start, to, kind: to === graph.success ? 'complete' : to === graph.failure ? 'cancel' : 'move',
  }))
  return <section aria-label={t('stages')} className={stageStripClass}>
    <CardStages dark={dark} locale={i18n.locale} t={t} graph={graph} choices={options(schema.fields[graph.field])}
      stage={graph.start} kind="start" transitions={transitions} />
  </section>
}

type Props = Screen & { row: RecordProjection; version: number; paused: boolean; refresh: () => void }

export function PipelineStrip(props: Props) {
  const { row, version, dark, schema, csrfToken, paused } = props
  const { t, i18n, action, problem } = useLabels(dark)
  const { t: p } = usePipelineLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const path = 'records/' + schema.object + '/' + row.id
  const [edge, choose] = useState<Edge & { inputs: string[] }>()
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
  const previous = useRef<{ command: string; key: string }>(undefined)
  const send = useMutation({
    mutationFn: async ({ target, values = {} }: { target: Edge; values?: RecordValues }) => {
      if (!state || state.version !== version || state.modelRevision !== schema.revision) throw new RecordRequestError(409)
      const body = { version: state.version, modelRevision: state.modelRevision, to: target.to, values }
      const command = JSON.stringify(body)
      if (previous.current?.command !== command) previous.current = { command, key: crypto.randomUUID() }
      return transitionRecord({ object: schema.object, id: row.id, field: state.field }, csrfToken, body, previous.current.key)
    },
    onSuccess() { choose(undefined); props.refresh() },
    onError(reason, { target, values }) {
      const required = missingFields(reason, schema.object, row.id)
      if (required.length) choose({ ...target, inputs: [...(edge?.inputs ?? []), ...targetInputs(reason, schema.object, row.id)], required: [...new Set([...(values && target.required || []), ...required])] })
      if (reason instanceof RecordRequestError && [403, 404, 409].includes(reason.status) && reason.code !== 'PIPELINE_CAPACITY') {
        choose(undefined)
        props.refresh()
      }
    },
  })
  // Dialogs and retry keys belong to a specific transition source version.
  useLayoutEffect(() => {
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
  const graph = schema.pipelines?.find(item => item.field === state.field && (!state.pipeline || item.key === state.pipeline))
  const name = (key: string) => choices.find(item => item.key === key)?.label || key
  const visits = pages.flatMap(page => page?.history ?? [])
  const stale = !stages.isPending && (state.version !== version || state.modelRevision !== schema.revision)
  const locked = paused || send.isPending || stale
  function select(target: Edge) {
    if (locked || stages.isPending) return
    send.reset()
    send.mutate({ target })
  }
  const proposed = targetRow(row, edge?.inputs)
  return <section aria-label={t('stages')} className={stageStripClass} inert={stages.isPending}>
    {stale && <div className="flex items-center gap-2"><Alert dark={dark} tone="warning" title={p('stale')} />{reload}</div>}
    <CardStages dark={dark} locale={i18n.locale} t={t} graph={graph} choices={choices} stage={state.stage}
      kind={state.kind} transitions={state.transitions} select={locked ? undefined : select}
      history={{ key: [path, version, schema.revision].join('/'), visits, timeZone, footer: <>
        {stages.isFetchNextPageError && <Alert dark={dark} tone="error" title={problem(stages.error)} />}
        {stages.hasNextPage && <ButtonControl label={t('more')} appearance={{ ...action, size: 'md' }} disabled={stages.isFetching}
          onClick={() => void stages.fetchNextPage()} />}
      </> }} />
    {!edge && <TransitionFailure dark={dark} error={send.error} />}
    {edge?.required && (canSupplyFields(schema, proposed, edge.required) ? <TransitionDialog {...props} row={proposed} required={edge.required} title={name(edge.to)} pending={send.isPending} locked={locked}
      error={send.variables?.values && send.error} clear={send.reset} close={() => { choose(undefined); send.reset() }}
      submit={values => send.mutate({ target: edge, values })} /> : <Alert dark={dark} tone="error" title={p('inputUnavailable')} />)}
  </section>
}
