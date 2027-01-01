import { Tabs } from '@base-ui/react/tabs'
import {
  IconArrowRight, IconArrowsRightLeft, IconChartDots, IconCircle, IconCircleCheck, IconCircleX, IconList, IconPlayerPlay,
  IconPlus, IconSettings,
} from '@tabler/icons-react'
import { lazy, Suspense, useState } from 'react'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import { SettingsDialog, useDialogChanges } from '../ui/SettingsDialog'
import { ButtonControl } from '../ui/ActionControls'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { optionKey, optionLabel } from '../ui/catalog-model'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, StageRoleFields, TextEntry } from './BuilderFields'
import { catalogOptions } from './BuilderOptions'
import { PipelineDirectory, PipelineHeading } from './BuilderPipelines'
import { definitionFieldCaption, type Definition } from './builder-model'
import { PipelineDialog, type Selection } from './PipelineDialog'
import { defaultPipelineLabel, paint } from './pipeline'
import {
  activatePipeline, addPipeline, eligibleFields, graphIssue, pipelineIssue, pipelineOptions, pipelineRows, readGraph, renamePipeline,
  stageOptions, terminal, type Catalogs, type Graph, type PipelineRow,
} from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'
import { stagePlan, type StageRoles } from './pipeline-stages'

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
  const { object, definition, dark, catalogs, allowNewField = true } = props
  const { t, locale } = usePipelineLabels(dark)
  const [selected, select] = useState<string>()
  const [dialog, show] = useState<PipelineRow | 'new'>()
  const root = readGraph(definition)
  if (['User', 'Role', 'Group'].includes(object)) return <Alert dark={dark} tone="info" title={t('unsupported')} />
  if (definition.settings?.pipeline != null && !root) return <Alert dark={dark} tone="error" title={t('invalid')} />
  const selector = root?.selector ? pipelineOptions(definition, root.selector, catalogs) : undefined
  const options = catalogOptions(selector?.values ?? [])
  const rows = pipelineRows(root, options, locale)
  const row = rows.find(item => item.key === selected)
  const graph = row && readGraph(definition, row.key)
  const used = new Set(rows.map(item => item.key))
  const names = new Map(options.map(option => [option.key, optionLabel(option, locale)]))
  const unused = options.filter(option => option.active !== false && !used.has(option.key)).map(option => option.key)
  const canAppend = selector?.canAppend ?? allowNewField
  const problem = pipelineIssue(root)
  const canAdd = root ? rows.length < 30 && !problem && (canAppend || unused.length > 0) :
    allowNewField || eligibleFields(definition, catalogs).length > 0
  return <FieldSet usage="admin" locale={locale}>
    {problem && row?.key !== problem.key && <Alert dark={dark} tone="warning"
      title={rows.find(row => row.key === problem.key)?.label ?? problem.key} description={t(problem.issue)} />}
    {row && graph ? <div className="grid min-w-0 gap-3">
      <PipelineHeading dark={dark} row={row} back={() => select(undefined)} />
      {graph.selector && <Alert dark={dark} tone="info" title={t('sharedStages')} />}
      <Editor key={row.key} {...props} graph={graph} />
    </div> : <>
      <PipelineDirectory object={object} dark={dark} rows={rows} open={select} add={canAdd ? () => show('new') : undefined}
        rename={root && (!selector || selector.editable) ? show : undefined} />
      {!root && !canAdd && <Alert dark={dark} tone="info" title={t('noFields')} />}
      {selector && !selector.editable && <Alert dark={dark} tone="info" title={t('shared')} />}
      {dialog && <PipelineForm {...props} root={root} item={dialog === 'new' ? undefined : dialog}
        names={names} unused={unused} used={used} canAppend={canAppend} close={() => show(undefined)} choose={select} />}
    </>}
  </FieldSet>
}

function PipelineForm({ dark, object, definition, catalogs, onChange, close, choose, names, unused, used, canAppend,
  root, item, allowNewField = true }: PipelineProps & {
  root?: Graph; item?: PipelineRow; names: Map<string, string>; unused: string[]; used: Set<string>
  canAppend: boolean; close: () => void; choose: (key: string) => void
}) {
  const { t, locale, primary, input } = usePipelineLabels(dark)
  const choices = root ? [] : eligibleFields(definition, catalogs)
  const [field, setField] = useState(choices[0] ?? '$new')
  const [assigned, assign] = useState<StageRoles>()
  const options = !root && field !== '$new' ? stageOptions(definition, field, catalogs, locale).filter(item => item.active) : []
  const defaultValue = definition.fields?.[field]?.settings?.defaultValue
  const roles = assigned ?? (typeof defaultValue === 'string' && options.some(item => item.key === defaultValue)
    ? { start: defaultValue } : {})
  const [name, rename] = useState(item?.label ?? (root ? '' : defaultPipelineLabel(locale)))
  const [key, setKey] = useState(item?.key ?? (root ? '' : 'main'))
  const [selected, select] = useState(!root || canAppend ? '$new' : unused[0])
  const adding = !item && selected === '$new'
  const validKey = optionKey.test(key) && !names.has(key) && !used.has(key)
  const label = name.trim()
  const validName = !!label && [...label].length <= 120 && !label.includes('\0')
  const validField = !!root || field === '$new' && allowNewField ||
    choices.includes(field) && !!stagePlan(options.map(option => option.key), roles)
  const valid = item ? validName && label !== item.label :
    adding ? validKey && validName && validField : unused.includes(selected)
  const title = t(item ? 'renamePipeline' : 'addPipeline')
  const labels = { start: t('new'), normal: t('work'), success: t('won'), failure: t('lost'), stage: t('stage') }
  function apply() {
    if (!valid) return
    const next = adding ? key : selected
    if (item) onChange(renamePipeline(definition, item.key, label, locale, catalogs))
    else {
      onChange(root ? addPipeline(definition, next, label, t('title'), catalogs) :
        activatePipeline(definition, field === '$new' ? undefined : field,
          { ...labels, pipeline: { key, label } }, { available: catalogs, roles }))
      choose(next)
    }
    close()
  }
  const dirty = useDialogChanges(field, name, key, selected, assigned)
  return <SettingsDialog dark={dark} title={title} onClose={close} dirty={dirty} cancelLabel={t('cancel')}
    onSave={apply} saveDisabled={!valid}
    actions={<ButtonControl label={t('apply')} appearance={primary} disabled={!valid} onClick={apply} />}>
    {!item && unused.length > 0 && <Choice dark={dark} label={t('title')} value={selected}
      items={canAppend ? ['$new', ...unused] : unused}
      display={key => key === '$new' ? t('newOption') : names.get(key) + ' · ' + key} change={select} />}
    {(item || adding) && <>
      <TextEntry dark={dark} label={t('pipelineName')} value={name} change={rename}
        issue={name && !validName ? t('invalidPipelineName') : undefined} />
      <TextEntry dark={dark} label={t('pipelineKey')} value={key} change={setKey} disabled={!!item}
        issue={adding && key && !validKey ? t('invalidPipelineKey') : undefined} />
    </>}
    {!root && <>
      <Choice label={t('field')} items={allowNewField ? ['$new', ...choices] : choices}
        dark={dark} value={field} change={next => { setField(next); assign(undefined) }} display={key =>
          key === '$new' ? t('newField') : definitionFieldCaption(object, definition, key, locale)} />
      {field !== '$new' && <StageRoleFields dark={dark} options={options} roles={roles} change={assign} />}
      <p className="text-sm text-muted">{t('existing')}</p>
      {allowNewField && field === '$new' && <div>
        <ButtonControl label={t('fieldOnly')} appearance={input} onClick={() => {
          onChange(activatePipeline(definition, undefined, labels, { fieldOnly: true }))
          close()
        }} />
      </div>}
    </>}
    {root && !item && <p className="text-sm text-muted">{t('selectorHint')}</p>}
  </SettingsDialog>
}

function Editor({ graph, ...props }: PipelineProps & { graph: Graph }) {
  const { dark, definition } = props
  const { t, input, action, primary, locale } = usePipelineLabels(dark)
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
  const options = new Map(stageOptions(definition, graph.field, props.catalogs, locale).map(option => [option.key, option]))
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
      <h3 className="me-auto font-semibold">{t('field')} · {definitionFieldCaption(props.object, definition, graph.field, locale)}</h3>
      <ButtonControl label={t('settings')} appearance={action} leading={<IconSettings />} onClick={() => edit({ type: 'settings' })} />
      <ButtonControl label={t('addStage')} appearance={input} leading={<IconPlus />}
        disabled={!canAdd || graph.stages.length >= 200} onClick={() => stage()} />
      <ButtonControl label={t('addEdge')} appearance={primary} leading={<IconPlus />}
        disabled={graph.stages.length < 2 || graph.transitions.length >= 2000} onClick={() => edge()} />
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
          {graph.transitions.map(({ from, to, disabled }, i) => <li className="flex flex-wrap items-center justify-between p-1" key={i}>
            <ButtonControl appearance={action} label={name(from) + ' → ' + name(to)} leading={<IconArrowRight />} onClick={() => edge(i)} />
            {disabled && <span className="px-2 text-sm text-muted">{t('disabledEdge')}</span>}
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
