import { Tabs } from '@base-ui/react/tabs'
import {
  IconArrowRight, IconArrowsRightLeft, IconChartDots, IconCircle, IconCircleCheck, IconCircleX, IconList, IconPlayerPlay,
  IconPlus, IconSettings,
} from '@tabler/icons-react'
import { lazy, Suspense, useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { Choice } from './BuilderFields'
import type { Definition } from './builder-model'
import { PipelineDialog, type Selection } from './PipelineDialog'
import { paint } from './pipeline'
import {
  activatePipeline, eligibleFields, graphIssue, readGraph, stageOptions, terminal, type Catalogs, type Graph,
} from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'

export type PipelineProps = {
  dark: boolean
  object: string
  csrfToken: string
  allowNewField?: boolean
  catalogs?: Catalogs
  definition: Definition
  onChange: (next: Definition) => void
}

const PipelineCanvas = lazy(async () => ({ default: (await import('./PipelineCanvas')).PipelineCanvas }))
const modes = { graph: IconChartDots, stages: IconList, transitions: IconArrowsRightLeft }
export const stageIcons = { start: IconPlayerPlay, normal: IconCircle, success: IconCircleCheck, failure: IconCircleX }

export function PipelineSettings(props: PipelineProps) {
  const { object, definition, dark } = props
  const { t, locale } = usePipelineLabels(dark)
  const graph = readGraph(definition)
  if (['User', 'Role', 'Group'].includes(object)) return <Alert dark={dark} tone="info" title={t('unsupported')} />
  if (definition.settings?.pipeline != null && !graph) return <Alert dark={dark} tone="error" title={t('invalid')} />
  return <FieldSet usage="admin" locale={locale}>
    {graph ? <Editor {...props} graph={graph} /> : <Activate {...props} />}
  </FieldSet>
}

function Activate({ definition, onChange, dark, catalogs, allowNewField = true }: PipelineProps) {
  const { t, primary, input } = usePipelineLabels(dark)
  const choices = eligibleFields(definition, catalogs)
  const [field, select] = useState(choices[0] ?? '$new')
  const labels = { start: t('new'), normal: t('work'), success: t('won'), failure: t('lost'), stage: t('stage') }
  if (!allowNewField && !choices.length) return <Alert dark={dark} tone="info" title={t('noFields')} />
  return <section className="grid gap-3 rounded-lg border border-divider bg-surface p-4">
    <h3 className="font-semibold">{t('title')}</h3>
    <p className="text-sm text-muted">{t('intro')}</p>
    <p className="text-sm text-muted">{t('existing')}</p>
    <div className="grid items-end gap-3 sm:grid-cols-[1fr_auto]">
      <Choice label={t('field')} items={allowNewField ? ['$new', ...choices] : choices} dark={dark} value={field} change={select}
        display={key => {
          const label = definition.fields?.[key]?.settings?.label
          return key === '$new' ? t('newField') : typeof label === 'string' ? label + ' · ' + key : key
        }} />
      <ButtonControl label={t('enable')} appearance={primary} disabled={field !== '$new' && !choices.includes(field)}
        onClick={() => onChange(activatePipeline(definition, field === '$new' ? undefined : field, labels, false, catalogs))} />
    </div>
    {allowNewField && field === '$new' && <div>
      <ButtonControl label={t('fieldOnly')} appearance={input} onClick={() => {
        const next = activatePipeline(definition, undefined, labels, true)
        const added = eligibleFields(next, catalogs).find(key => !choices.includes(key))
        if (added) select(added)
        onChange(next)
      }} />
    </div>}
  </section>
}

function Editor({ graph, ...props }: PipelineProps & { graph: Graph }) {
  const { dark, definition } = props
  const { t, input, action, primary } = usePipelineLabels(dark)
  const [tab, select] = useState('graph')
  const [editing, edit] = useState<Selection>()
  const [disabling, confirm] = useState(false)
  function disable() {
    const settings = { ...definition.settings }
    delete settings.pipeline
    props.onChange({ ...definition, settings })
  }
  const issue = graphIssue(graph)
  const options = new Map(stageOptions(definition, graph.field, props.catalogs).map(option => [option.key, option]))
  const name = (key: string) => options.get(key)?.label ?? key
  const color = (key: string) => paint(options.get(key)?.color)?.backgroundColor
  const stages = new Map(graph.stages.map(stage => [stage.key, stage]))
  const shared = !Array.isArray(definition.fields?.[graph.field]?.settings?.options)
  const canAdd = !shared || [...options.values()].some(option => option.active && !stages.has(option.key))
  const final = (key: string) => stages.has(key) && terminal(stages.get(key)!)
  const stage = (key?: string) => edit({ type: 'stage', key })
  const edge = (index?: number, from?: string, to?: string) => edit({ type: 'edge', index, from, to })
  return <div className="grid min-w-0 gap-3">
    <header className="flex flex-wrap items-center gap-2">
      <h3 className="me-auto font-semibold">{t('field')} · {graph.field}</h3>
      <ButtonControl label={t('settings')} appearance={action} leading={<IconSettings />} onClick={() => edit({ type: 'settings' })} />
      <ButtonControl label={t('addStage')} appearance={input} leading={<IconPlus />}
        disabled={!canAdd || graph.stages.length >= 200} onClick={() => stage()} />
      <ButtonControl label={t('addEdge')} appearance={primary} leading={<IconPlus />}
        disabled={graph.transitions.length >= 2000} onClick={() => edge()} />
    </header>
    {issue && <Alert tone="warning" dark={dark} title={t(issue)} />}
    {shared && <Alert tone="info" dark={dark} title={t('shared')} />}
    <Tabs.Root value={tab} onValueChange={select} className="grid min-w-0 gap-2">
      <ViewTabList label={t('title')} variant="pill" dark={dark}>
        {(['graph', 'stages', 'transitions'] as const).map(key =>
          <ViewTab key={key} value={key} icon={modes[key]} active={tab === key} name={t(key)} />)}
      </ViewTabList>
      <Tabs.Panel value="graph" className="min-w-0">
        <Suspense fallback={<p role="status">{t('loading')}</p>}>
          <PipelineCanvas dark={dark} graph={graph} name={name} color={color} stage={stage} edge={edge} />
        </Suspense>
      </Tabs.Panel>
      <Tabs.Panel value="stages">
        <ul className="divide-y divide-divider rounded-lg border border-divider bg-surface">
          {graph.stages.map(item => {
            const Icon = stageIcons[item.kind]
            return <li className="flex min-w-0 flex-wrap items-center gap-2 border-s-4 border-s-divider px-2 py-1"
              style={{ borderInlineStartColor: color(item.key) }} key={item.key}>
              <ButtonControl appearance={action} label={name(item.key)} leading={<Icon />} onClick={() => stage(item.key)} />
              <span className="me-auto text-sm text-muted">{item.key}</span>
              {!!item.wip && <span className="text-sm">{t('wip')} · {item.wip}</span>}
              <span className="text-sm">{t(item.kind)}</span>
            </li>
          })}
        </ul>
      </Tabs.Panel>
      <Tabs.Panel value="transitions">
        <ul className="divide-y divide-divider rounded-lg border border-divider bg-surface">
          {graph.transitions.map(({ from, to }, i) => <li className="flex flex-wrap items-center justify-between p-1" key={i}>
            <ButtonControl appearance={action} label={name(from) + ' → ' + name(to)} leading={<IconArrowRight />} onClick={() => edge(i)} />
            {final(from) && <span className="px-2 text-sm text-muted">{t('reopen')}</span>}
          </li>)}
        </ul>
      </Tabs.Panel>
    </Tabs.Root>
    <div><ButtonControl label={t('disable')} appearance={action} onClick={() => confirm(true)} /></div>
    {disabling && <MessageDialog open dark={dark} tone="warning" size="md" title={t('disableQuestion')}
      description={t('disableHint')} cancelLabel={t('cancel')} confirm={{ label: t('disable'), onClick: disable }}
      onClose={() => confirm(false)} />}
    {editing && <PipelineDialog {...props} graph={graph} editing={editing} close={() => edit(undefined)} />}
  </div>
}
