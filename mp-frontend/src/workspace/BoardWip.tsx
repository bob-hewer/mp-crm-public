import { useMutation, useQuery } from '@tanstack/react-query'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useBuilderLabels } from './BuilderFields'
import { manager, receipt, review, setting, sourceFor, type Definition } from './builder-model'
import { useLimits } from './PipelineDialog'
import { defaultAssignee, readGraph, terminal, writeGraph, type Graph } from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'
import { quiet, type Screen, useSubject } from './runtime'
import { label, options } from './schema'

type Props = Screen & { field: string; pipeline?: string; stage?: string; close: () => void; refresh: () => void }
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
      return { graph, definition }
    },
  })
  if (source.data && !source.isError) return <LimitEditor {...props} {...source.data} />
  const missing = source.error instanceof RecordRequestError && source.error.code === 'no_pipeline'
  return <Modal open onClose={close} title={t('boardLimit')}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid w-96 max-w-full gap-3 p-3">
        {source.isError ? <>
          <Alert tone="error" dark={dark} title={missing ? t('missingPipeline') : problem(source.error)} />
          <ButtonControl label={t('reload')} appearance={dialogSecondary(dark)} onClick={() => { close(); refresh() }} />
        </> : <ShellLoading>{t('loading')}</ShellLoading>}
        <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} />
      </div>
    </FieldSet>
  </Modal>
}

function LimitEditor({ dark, schema, csrfToken, definition, graph, stage, close, refresh }: Props & {
  graph: Graph; definition: Definition
}) {
  const { object, revision } = schema
  const { t, b, i18n, primary, problem } = useBuilderLabels(dark)
  const pipe = usePipelineLabels(dark)
  const option = (key: string) => options(schema.fields[graph.field]).find(value => value.key === key)?.label ?? key
  const active = graph.stages.find(item => item.key === stage)
  const target = active ?? graph
  const assignee = graph.assignee ?? defaultAssignee(definition)
  const { controls, values, valid } = useLimits(dark, target, assignee)
  const changed = values.wip !== target.wip || values.perAssignee !== target.perAssignee
  const preview = useMutation({
    ...quiet,
    mutationFn: async () => {
      const next = active ? { ...graph, stages: graph.stages.map(item => item === active ? { ...item, ...values } : item) }
        : { ...graph, ...values }
      const body = { revision, objects: { [object]: writeGraph(definition, values.perAssignee ? { ...next, assignee } : next) } }
      const result = review.parse(await request(path + '/preview', { method: 'POST', csrfToken, body }))
      if (result.revision !== revision || !result.objects.some(item => item.key === object)) throw new RecordRequestError(409)
      return { body, candidate: result.candidate }
    },
  })
  const publish = useMutation({
    ...quiet,
    mutationFn: async (reviewed: NonNullable<typeof preview.data>) => {
      const result = receipt.parse(await request(path, { method: 'POST', csrfToken, body: reviewed.body }))
      if (result.revision !== reviewed.candidate) throw new RecordRequestError(409)
    },
    onSuccess: () => { close(); refresh() },
  })
  const busy = preview.isPending || publish.isPending
  const error = publish.error ?? preview.error
  const stale = error instanceof RecordRequestError && error.status === 409
  const selected = schema.pipelines?.find(item => item.key === (graph.key ?? 'main'))
  const title = [active ? t('laneLimit') : t('boardLimit'), selected && (selected.label || pipe.t('primary')), active && option(active.key)].filter(Boolean).join(' · ')
  const unlimited = t('noLimit')
  return <Modal open onClose={() => { if (!busy) close() }} title={title}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid w-[30rem] max-w-full grid-cols-1 gap-3 p-3">
        <h2 className="font-semibold">{title}</h2>
        <p className="text-sm text-muted">{t('limitScope')}</p>
        {!active && <p>{t('countedStages')} · {graph.stages.filter(item => !terminal(item)).map(item => option(item.key)).join(', ')}</p>}
        {assignee && <p>{pipe.t('assignee')} · {schema.fields[assignee] ? label(assignee, schema.fields[assignee]) : assignee}</p>}
        {preview.data ? <>
          <h3 className="font-semibold">{b('review')}</h3>
          <p>{pipe.t('wip')} · {target.wip ?? unlimited} → {values.wip ?? unlimited}</p>
          <p>{pipe.t('perAssignee')} · {target.perAssignee ?? unlimited} → {values.perAssignee ?? unlimited}</p>
        </> : <fieldset disabled={busy}>{controls}</fieldset>}
        {error && <Alert dark={dark} tone="error"
          title={error instanceof RecordRequestError && error.code === 'PIPELINE_CAPACITY' ? t('capacity') : problem(error)} />}
        <footer className="flex flex-wrap justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={busy} onClick={close} />
          {stale || publish.isError ? <ButtonControl label={t('reload')} appearance={primary}
            onClick={() => { close(); refresh() }} /> : preview.data ? <>
            <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} disabled={busy} onClick={() => preview.reset()} />
            <ButtonControl label={b('publish')} appearance={primary} disabled={busy}
              onClick={() => { if (preview.data) publish.mutate(preview.data) }} />
          </> : <ButtonControl label={b('preview')} appearance={primary} disabled={busy || !valid || !changed}
            onClick={() => preview.mutate()} />}
        </footer>
      </div>
    </FieldSet>
  </Modal>
}
