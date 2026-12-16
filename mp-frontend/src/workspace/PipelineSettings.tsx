import { Tabs } from '@base-ui/react/tabs'
import {
  IconArrowRight, IconArrowsRightLeft, IconChartDots, IconCircle, IconCircleCheck, IconCircleX, IconList, IconPlayerPlay,
  IconPlus, IconSettings,
} from '@tabler/icons-react'
import { lazy, Suspense, useState } from 'react'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import { Modal } from '../ui/Modal'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { optionKey } from '../ui/catalog-model'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry } from './BuilderFields'
import type { Definition } from './builder-model'
import { PipelineDialog, type Selection } from './PipelineDialog'
import { paint } from './pipeline'
import {
  activatePipeline, addPipeline, eligibleFields, graphIssue, pipelineOptions, readGraph, stageOptions, terminal, type Catalogs, type Graph,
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
  const { t, locale, input } = usePipelineLabels(dark)
  const [selected, select] = useWorkspaceState('settings.pipeline.' + object, z.string().optional(), undefined)
  const [creating, create] = useState(false)
  const root = readGraph(definition)
  const graph = selected && root?.alternatives?.some(item => item.key === selected) ? readGraph(definition, selected) : root
  const options = root?.selector ? stageOptions(definition, root.selector, props.catalogs) : []
  const names = new Map(options.map(option => [option.key, option.label]))
  const keys = root?.key ? [root.key, ...(root.alternatives ?? []).map(item => item.key)] : []
  const unused = options.filter(option => option.active && !keys.includes(option.key)).map(option => option.key)
  const canAppend = root?.selector ? pipelineOptions(definition, root.selector, props.catalogs).canAppend : props.allowNewField !== false
  const canAdd = root && keys.length < 30 && !graphIssue(root) && (canAppend || unused.length > 0)
  if (['User', 'Role', 'Group'].includes(object)) return <Alert dark={dark} tone="info" title={t('unsupported')} />
  if (definition.settings?.pipeline != null && !graph) return <Alert dark={dark} tone="error" title={t('invalid')} />
  return <FieldSet usage="admin" locale={locale}>
    {graph ? <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-3">
        {graph.key && <div className="min-w-52 flex-1"><Choice dark={dark} label={t('title')} items={keys}
          display={key => names.get(key) ?? key} value={graph.key} change={select} /></div>}
        {canAdd && <ButtonControl label={t('addPipeline')} appearance={input} leading={<IconPlus />} onClick={() => create(true)} />}
      </div>
      {creating && canAdd && <NewPipeline {...props} names={names} unused={unused} canAppend={canAppend}
        close={() => create(false)} choose={select} />}
      {graph.selector && <Alert dark={dark} tone="info" title={t('sharedStages')} />}
      <Editor key={graph.key} {...props} graph={graph} />
    </div> : <Activate {...props} />}
  </FieldSet>
}

function NewPipeline({ dark, definition, catalogs, onChange, close, choose, names, unused, canAppend }: PipelineProps & {
  names: Map<string, string>; unused: string[]; canAppend: boolean; close: () => void; choose: (key: string) => void
}) {
  const { t, primary } = usePipelineLabels(dark)
  const [first, setFirst] = useState(t('primary'))
  const [name, rename] = useState('')
  const [key, setKey] = useState('')
  const [selected, select] = useState(canAppend ? '$new' : unused[0])
  const adding = selected === '$new'
  const validKey = optionKey.test(key) && !names.has(key) && (names.size > 0 || key !== 'main')
  const valid = adding ? canAppend && validKey && name.trim() && [...name.trim()].length <= 120 &&
    first.trim() && [...first.trim()].length <= 120 : unused.includes(selected)
  return <Modal title={t('addPipeline')} open onClose={close}>
    <div className="grid w-96 max-w-full gap-3 p-3">
      <h2 className="font-semibold">{t('addPipeline')}</h2>
      {!names.size && <TextEntry dark={dark} label={t('primaryName')} value={first} change={setFirst} />}
      {unused.length > 0 && <Choice dark={dark} label={t('title')} value={selected}
        items={canAppend ? ['$new', ...unused] : unused} display={key => names.get(key) ?? t('newOption')} change={select} />}
      {adding && <>
        <TextEntry dark={dark} label={t('pipelineName')} value={name} change={rename} />
        <TextEntry dark={dark} label={t('pipelineKey')} value={key} change={setKey}
          issue={key && !validKey ? t('invalidPipelineKey') : undefined} />
      </>}
      <p className="text-sm text-muted">{t('selectorHint')}</p>
      <footer className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
        <ButtonControl label={t('apply')} appearance={primary} disabled={!valid} onClick={() => {
          const next = adding ? key : selected
          onChange(addPipeline(definition, next, name.trim(), first.trim(), t('title'), catalogs))
          choose(next)
          close()
        }} />
      </footer>
    </div>
  </Modal>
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
  const [tab, select] = useWorkspaceState('settings.pipelineTab.' + props.object, z.enum(['graph', 'stages', 'transitions']), 'graph')
  const [editing, edit] = useState<Selection>()
  const [disabling, confirm] = useState(false)
  const disableLabel = t(graph.selector ? 'disableAll' : 'disable')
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
  const { linked, canAppend } = pipelineOptions(definition, graph.field, props.catalogs)
  const canAdd = canAppend || [...options.values()].some(option => option.active && !stages.has(option.key))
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
    {linked && <Alert tone="info" dark={dark} title={t('shared')} />}
    <Tabs.Root value={tab} onValueChange={select} className="grid min-w-0 gap-2">
      <ViewTabList label={t('title')} variant="pill" dark={dark}>
        {(['graph', 'stages', 'transitions'] as const).map(key =>
          <ViewTab key={key} value={key} icon={modes[key]} active={tab === key} name={t(key)} />)}
      </ViewTabList>
      <Tabs.Panel value="graph" className="min-w-0">
        <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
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
    <div><ButtonControl label={disableLabel} appearance={action} onClick={() => confirm(true)} /></div>
    {disabling && <MessageDialog open dark={dark} tone="warning" size="md" title={t(graph.selector ? 'disableAllQuestion' : 'disableQuestion')}
      description={t(graph.selector ? 'disableAllHint' : 'disableHint')} cancelLabel={t('cancel')} confirm={{ label: disableLabel, onClick: disable }}
      onClose={() => confirm(false)} />}
    {editing && <PipelineDialog {...props} graph={graph} editing={editing} close={() => edit(undefined)} />}
  </div>
}
