import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useBoardSourceGuard } from './BoardSettings'
import { useBuilderLabels } from './BuilderFields'
import type { PipelineColumn } from './Boards'
import { manager, objectValue, receipt, review, setting, sourceFor, type Definition, type Publication } from './builder-model'
import { catalogWrite } from './catalog-updates'
import { PipelineDialog, useLimits, type Selection } from './PipelineDialog'
import { defaultAssignee, graphIssue, readGraph, stageOptions, terminal, writeGraph, type Catalogs, type Graph } from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'
import { quiet, type Screen, useSubject } from './runtime'
import { label, options } from './schema'

type Props = Screen & Partial<PipelineColumn> & {
  field: string; pipeline?: string; editCatalog?: boolean; close: () => void; refresh: () => void
}
const path = 'admin/metadata'

export function BoardWip(props: Props) {
  const { dark, schema, field, stage, csrfToken, close, refresh } = props
  const { object, revision } = schema
  const { t, i18n, problem } = useBuilderLabels(dark)
  const subject = useSubject()
  const source = useQuery({
    ...quiet, staleTime: Infinity, queryKey: ['crm', 'board-limits', subject, object, field, props.pipeline, stage, revision],
    queryFn: async ({ signal }) => {
      const current = manager.parse(await request(path, { method: 'GET' }, signal))
      if (current.revision !== revision) throw new RecordRequestError(409)
      const item = current.objects.find(value => value.key === object)
      if (!item?.open || item.instance === false || !setting(item, 'pipeline')?.editable) throw new RecordRequestError(403)
      // Only a full authored definition can safely replace the object. The
      // manager's public properties can omit settings or nested conditions.
      const definition = await sourceFor(object, csrfToken, signal)
      const graph = readGraph(definition, props.pipeline)
      if (!graph || graph.field !== field || stage !== undefined && !graph.stages.some(item => item.key === stage)) {
        throw new RecordRequestError(400, 'no_pipeline')
      }
      return { graph, definition, catalogs: current.optionCatalogs }
    },
  })
  if (source.data && !source.isError) return <LimitEditor {...props} {...source.data} />
  if (!stage && source.error instanceof RecordRequestError && source.error.status === 403) return null
  const missing = source.error instanceof RecordRequestError && source.error.code === 'no_pipeline'
  const feedback = <>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid w-96 max-w-full gap-3 p-3">
        {source.isError ? <>
          <Alert tone="error" dark={dark} title={missing ? t('missingPipeline') : problem(source.error)} />
          <ButtonControl label={t('reload')} appearance={dialogSecondary(dark)} onClick={() => { close(); refresh() }} />
        </> : <ShellLoading>{t('loading')}</ShellLoading>}
        {stage && <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} />}
      </div>
    </FieldSet>
  </>
  return stage ? <Modal open onClose={close} title={i18n._('board.columnSettings')}>{feedback}</Modal> : feedback
}

function LimitEditor({ dark, schema, csrfToken, definition, graph, catalogs, stage, side, inserted, editStage, editCatalog = false, close, refresh }: Props & {
  graph: Graph; definition: Definition; catalogs?: Catalogs
}) {
  const { object, revision } = schema
  const { t, b, i18n, primary, problem } = useBuilderLabels(dark)
  const pipe = usePipelineLabels(dark)
  const option = (key: string) => options(schema.fields[graph.field]).find(value => value.key === key)?.label ?? key
  const active = graph.stages.find(item => item.key === stage)
  const target = active ?? graph
  const assignee = graph.assignee ?? defaultAssignee(definition)
  const { controls, values, valid, dirty } = useLimits(dark, target, assignee, !stage ? t('boardWip') : undefined)
  const [draft, change] = useState(definition)
  const [editing, edit] = useState<Selection | undefined>(editStage ? { type: 'stage', editCatalog,
    ...side && active ? { position: graph.stages.indexOf(active) + Number(side === 'right'), cancel: close } : { key: stage },
  } : undefined)
  const amended = readGraph(draft, graph.key) ?? graph
  const current = side ? amended.stages.find(item => !graph.stages.some(before => before.key === item.key)) :
    amended.stages.find(item => item.key === stage)
  const issue = editStage && graphIssue(amended)
  const changed = editStage ? draft !== definition : values.wip !== target.wip || values.perAssignee !== target.perAssignee
  const preview = useMutation({
    ...quiet,
    mutationFn: async () => {
      const next = active ? { ...graph, stages: graph.stages.map(item => item === active ? { ...item, ...values } : item) }
        : { ...graph, ...values }
      const body: Publication = { revision, objects: {
        [object]: editStage ? draft : writeGraph(definition, values.perAssignee ? { ...next, assignee } : next),
      } }
      // Keep the field bound to the same list. Publish option metadata and
      // graph edits in one revision, never as two independent writes.
      const field = draft.fields?.[graph.field]
      const { catalogId } = objectValue(field?.settings?.optionSource)
      if (editStage && typeof catalogId === 'string' && Array.isArray(field?.settings?.options)) {
        const { options, ...settings } = field.settings
        body.catalogOptions = { [catalogId]: options }
        body.objects[object] = { ...draft, fields: { ...draft.fields, [graph.field]: { ...field, settings } } }
      }
      const result = review.parse(await request(path + '/preview', { method: 'POST', csrfToken, body }))
      if (result.revision !== revision || !result.objects.some(item => item.key === object)) throw new RecordRequestError(409)
      return { body, candidate: result.candidate }
    },
  })
  const publish = useMutation({
    ...quiet, mutationKey: catalogWrite('options'),
    mutationFn: async (reviewed: NonNullable<typeof preview.data>) => {
      const result = receipt.parse(await request(path, { method: 'POST', csrfToken, body: reviewed.body }))
      if (result.revision !== reviewed.candidate) throw new RecordRequestError(409)
    },
    onSuccess: () => {
      if (side && current) inserted?.(current.key)
      close()
      refresh()
    },
  })
  const busy = preview.isPending || publish.isPending
  useBoardSourceGuard(dirty, busy)
  const error = publish.error ?? preview.error
  const stale = error instanceof RecordRequestError && error.status === 409
  const selected = schema.pipelines?.find(item => item.key === (graph.key ?? 'main'))
  const heading = editStage ? i18n._('board.stageSettings') : active ? i18n._('board.columnSettings') : t('boardLimit')
  const names = new Map(stageOptions(draft, amended.field, catalogs, pipe.locale).map(item => [item.key, item.label]))
  const name = (key: string) => names.get(key) ?? option(key)
  const title = [heading, selected && (selected.label || pipe.t('primary')), current && name(current.key)].filter(Boolean).join(' · ')
  const start = amended.stages.find(item => item.kind === 'start')?.key
  const needsRoute = side && current && current.key !== start && !amended.transitions.some(edge => edge.to === current.key)
  const unlimited = t('noLimit')
  const editor = <>
        <h2 className="font-semibold">{title}</h2>
        {editStage ? <>
          {preview.data && <h3 className="font-semibold">{b('review')}</h3>}
          {current ? <>
            <p>{name(current.key)} · {pipe.t(current.kind)} · {pipe.t('wip')} {current.wip ?? unlimited}</p>
            {!preview.data && <ButtonControl label={pipe.t('editStage')} appearance={pipe.action} disabled={busy}
              onClick={() => edit({ type: 'stage', key: current.key, editCatalog })} />}
          </> : <p>{pipe.t('keepOption')}</p>}
          <h3 className="font-semibold">{pipe.t('transitions')}</h3>
          {amended.transitions.map(({ from, to }, index) => {
            if (from !== current?.key && to !== current?.key) return null
            const caption = name(from) + ' → ' + name(to)
            return preview.data ? <p key={index}>{caption}</p> : <ButtonControl key={index} label={caption}
              appearance={pipe.action} disabled={busy} onClick={() => edit({ type: 'edge', index })} />
          })}
          {!preview.data && <ButtonControl label={pipe.t('addEdge')} appearance={pipe.action}
            disabled={busy || amended.transitions.length >= 2000} onClick={() => edit(needsRoute ?
              { type: 'edge', from: start, to: current.key } : { type: 'edge', from: current?.key })} />}
          {issue && <Alert tone="warning" dark={dark} title={pipe.t(issue)} />}
          {editing && <PipelineDialog dark={dark} object={object} csrfToken={csrfToken} definition={draft} graph={amended}
            catalogs={catalogs} editing={editing} close={() => edit(undefined)} onChange={change} />}
        </> : <>
          {active && <h3 className="font-semibold">{t('laneLimit')}</h3>}
          <p className="text-sm text-muted">{t('limitScope')}</p>
          {!active && <p>{t('countedStages')} · {graph.stages.filter(item => !terminal(item)).map(item => option(item.key)).join(', ')}</p>}
          {assignee && <p>{pipe.t('assignee')} · {schema.fields[assignee] ? label(assignee, schema.fields[assignee]) : assignee}</p>}
          {preview.data ? <>
            <h3 className="font-semibold">{b('review')}</h3>
            <p>{pipe.t('wip')} · {target.wip ?? unlimited} → {values.wip ?? unlimited}</p>
            <p>{pipe.t('perAssignee')} · {target.perAssignee ?? unlimited} → {values.perAssignee ?? unlimited}</p>
          </> : <fieldset disabled={busy}>{controls}</fieldset>}
        </>}
        {error && <Alert dark={dark} tone="error"
          title={error instanceof RecordRequestError && error.code === 'PIPELINE_CAPACITY' ? t('capacity') : problem(error)} />}
        <footer className="flex flex-wrap justify-end gap-2">
          {stage && <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={busy} onClick={close} />}
          {stale || publish.isError ? <ButtonControl label={t('reload')} appearance={primary}
            onClick={() => { close(); refresh() }} /> : preview.data ? <>
            <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} disabled={busy} onClick={() => preview.reset()} />
            <ButtonControl label={b('publish')} appearance={primary} disabled={busy}
              onClick={() => { if (preview.data) publish.mutate(preview.data) }} />
          </> : <ButtonControl label={b('preview')} appearance={primary} disabled={busy || !valid || !!issue || !changed}
            onClick={() => preview.mutate()} />}
        </footer>
  </>
  if (!stage) return <section className="grid min-w-0 grid-cols-1 gap-2.5">{editor}</section>
  return <Modal open onClose={() => { if (!busy) close() }} title={title}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid max-h-[85dvh] w-[30rem] max-w-full grid-cols-1 gap-3 overflow-auto p-3">{editor}</div>
    </FieldSet>
  </Modal>
}
