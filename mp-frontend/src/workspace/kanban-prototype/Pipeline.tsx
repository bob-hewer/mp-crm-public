import { IconPlus } from '@tabler/icons-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import { ButtonControl } from '../../ui/ActionControls'
import { CardSection } from '../../ui/card/CardSection'
import { Alert, useNotification } from '../../ui/feedback/Feedback'
import { FieldSet } from '../../ui/field-presentation'
import type { Definition } from '../builder-model'
import { PipelineDialog, type Selection } from '../PipelineDialog'
import { graphIssue, readGraph, stageOptions, writeGraph, type Graph, type Stage } from '../pipeline-editor'
import { usePipelineLabels } from '../pipeline-labels'
import type { Schema } from '../schema'
import { t, type Board, type Edit, type Lane } from './model'

function stageOf(lane: Lane): Stage {
  const kind = lane.id === 'new' ? 'start' : lane.outcome === 'completed' ? 'success'
    : lane.outcome === 'cancelled' ? 'failure' : 'normal'
  return { key: lane.id, kind, ...lane.stage, wip: Number(lane.limit) || undefined, perAssignee: Number(lane.personal) || undefined }
}

const fields = {
  title: { type: 'short_text', settings: { label: t('Название') } },
  amount: { type: 'decimal', settings: { label: t('Сумма') } },
  owner: { type: 'short_text', settings: { label: t('Ответственный') } },
  reason: { type: 'short_text', settings: { label: t('Причина возврата') } },
}

// Keep the existing editors on their own in-memory catalog, without a CRM session.
function demoQueries() {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false } } })
  const schema: Schema = {
    object: 'Order', revision: 'demo', maxHops: 0, titleField: 'title',
    fields: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, {
      ...field, create: true, update: true, multiple: false,
      attributes: [{ key, kind: key === 'amount' ? 'decimal' : 'text', role: 'value', sortable: true,
        operators: key === 'amount' ? ['eq', 'gt', 'gte', 'lt', 'lte', 'isNull'] : ['eq', 'ne', 'isNull', 'isNotNull'] }],
    }])),
  }
  client.setQueryData(['crm', 'schema', undefined, 'Order'], schema)
  client.setQueryData(['crm', 'expressions', 'functions'], { functions: [] })
  client.setQueryData(['crm', 'views', undefined, 'Order'], { items: [], preferences: { version: 1, favorites: [] } })
  const roles = [t('Менеджер'), t('Руководитель')].map((name, index) => ({
    id: '00000000-0000-4000-8000-00000000000' + index, values: { name },
  }))
  const processes = [
    { key: 'notify', publishedLabel: t('Уведомить ответственного') },
    { key: 'review', publishedLabel: t('Создать задачу на проверку') },
  ].map(process => ({ ...process, published: 1, pipeline: true, publishedObject: 'Order' }))
  client.setQueryData(['crm', 'builder-roles', undefined], { pages: [{ items: roles }], pageParams: [undefined] })
  client.setQueryData(['crm', 'pipeline-processes', undefined], { pages: [{ items: processes }], pageParams: [''] })
  return client
}

export function PipelineRules({ board, change, stage }: {
  board: Board; change: Edit; stage?: { key: string; close: () => void }
}) {
  const [client] = useState(demoQueries)
  const [editing, edit] = useState<Selection | undefined>(stage && { type: 'stage', key: stage.key })
  const notify = useNotification()
  const pipe = usePipelineLabels(false)
  const graph: Graph = {
    field: 'stage', stages: board.lanes.map(stageOf), transitions: board.transitions, assignee: 'owner',
    wip: Number(board.limit) || undefined, perAssignee: Number(board.personal) || undefined,
  }
  const options = board.lanes.map(lane => ({ key: lane.id, label: lane.name, color: lane.color }))
  const definition = writeGraph({ fields: { ...fields, stage: { type: 'enum', settings: { label: t('Этап'), options } } } }, graph)
  const name = (key: string) => options.find(item => item.key === key)?.label ?? key
  const issue = graphIssue(graph)
  function apply(next: Definition) {
    const updated = readGraph(next)!
    const values = stageOptions(next, updated.field, undefined, 'ru')
    const lanes = updated.stages.map((stage): Lane => {
      const option = values.find(item => item.key === stage.key)!
      const lane = board.lanes.find(item => item.id === stage.key)
      return { id: stage.key, name: option.label, color: option.color ?? '#94a3b8', hidden: lane?.hidden, stage,
        outcome: stage.kind === 'success' ? 'completed' : stage.kind === 'failure' ? 'cancelled' : 'open',
        limit: String(stage.wip ?? ''), personal: String(stage.perAssignee ?? '') }
    })
    change({ lanes, transitions: updated.transitions })
  }
  const editor = editing && <QueryClientProvider client={client}>
    <FieldSet usage="admin" locale="ru">
      <PipelineDialog dark={false} object="Order" csrfToken="" editing={editing} definition={definition}
        graph={graph} onChange={apply} close={stage?.close ?? (() => edit(undefined))} />
    </FieldSet>
  </QueryClientProvider>
  if (stage) return editor
  return <CardSection title={pipe.t('transitions')} dark={false}>
    <div className="grid gap-2 px-1 pt-1" onClickCapture={event => {
      if (event.target instanceof Element && event.target.closest('a[href^="/crm/workflows"]')) {
        event.preventDefault()
        notify({ tone: 'info', title: t('Редактор автоматизаций доступен в CRM') })
      }
    }}>
      {issue && <Alert dark={false} tone="warning" title={pipe.t(issue)} />}
      <div className="grid grid-cols-1 gap-1 @lg:grid-cols-2">
        {graph.transitions.map(({ from, to }, index) =>
          <ButtonControl key={from + '>' + to} label={name(from) + ' → ' + name(to)} appearance={pipe.action}
            onClick={() => edit({ type: 'edge', index })} />)}
        <ButtonControl leading={<IconPlus />} label={pipe.t('addEdge')} appearance={pipe.action}
          onClick={() => edit({ type: 'edge' })} />
      </div>
      {editor}
    </div>
  </CardSection>
}
