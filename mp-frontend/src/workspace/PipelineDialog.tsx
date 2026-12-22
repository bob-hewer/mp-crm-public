import { useLingui } from '@lingui/react'
import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ColorIconField } from '../ui/ColorIconField'
import { CrmField } from '../ui/CrmField'
import { optionKey } from '../ui/catalog-model'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { SettingsDialog, useDialogChanges } from '../ui/SettingsDialog'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { useRoleOptions } from './builder-access'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import { definitionFieldCaption } from './builder-model'
import { Conditions } from './BuilderConditions'
import { PipelineEffects, type DraftEffect } from './PipelineEffects'
import type { PipelineProps } from './PipelineSettings'
import {
  canLink, defaultAssignee, kinds, pipelineOptions, removeStage, saveStage, stageOptions, userFields, writeGraph, type Graph, type Stage,
} from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'
import { quiet, useSubject } from './runtime'
import { recordSchema, type Schema } from './schema'
import { catalog } from './workflow-model'

export type Selection = { type: 'settings' } |
  { type: 'stage'; key?: string; editCatalog?: boolean; position?: number; cancel?: () => void } |
  { type: 'edge'; index?: number; from?: string; to?: string }
type Props = PipelineProps & { graph: Graph; close: () => void }

export function PipelineDialog({ editing, ...props }: Props & { editing: Selection }) {
  const subject = useSubject()
  const result = useQuery({
    ...quiet, enabled: editing.type !== 'settings', queryKey: ['crm', 'schema', subject, props.object],
    queryFn: async ({ signal }) => recordSchema.parse(await request('records/' + props.object + '/schema', { method: 'GET' }, signal)),
  })
  const { t, action } = usePipelineLabels(props.dark)
  const schema = result.data
  const error = result.isError && <div className="flex items-center gap-2">
    <Alert dark={props.dark} tone="warning" title={t('schemaError')} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void result.refetch()} />
  </div>
  if (editing.type === 'settings') return <Settings {...props} />
  if (editing.type === 'stage') return <StageDialog {...props} editing={editing} schema={schema} error={error} />
  return <TransitionDialog {...props} editing={editing} schema={schema} error={error} />
}

function Editor({ dark, title, apply, close, remove, detail, dirty, children }: {
  dark: boolean; title: string; apply?: () => void; close: () => void; children: ReactNode
  remove?: () => void; detail?: string; dirty: boolean
}) {
  const { t, action, primary } = usePipelineLabels(dark)
  const [confirm, ask] = useState(false)
  return <SettingsDialog dark={dark} title={title} dirty={dirty} onClose={close} cancelLabel={t('cancel')}
    onSave={() => apply?.()} saveDisabled={!apply} actions={<>
    {remove && <ButtonControl className="order-first me-auto" label={t('remove')} appearance={{ ...action, tone: 'danger' }} leading={<IconTrash />}
      onClick={() => ask(true)} />}
    <ButtonControl label={t('apply')} appearance={primary} disabled={!apply} onClick={apply} />
  </>}>
    {children}
    {confirm && remove && <MessageDialog open dark={dark} tone="error" size="md" title={t(detail ? 'deleteStage' : 'deleteEdge')}
      description={detail} cancelLabel={t('cancel')} confirm={{ label: t('remove'), onClick: remove }} onClose={() => ask(false)} />}
  </SettingsDialog>
}

export function useLimits(dark: boolean, source: { wip?: number; perAssignee?: number }, assignee?: string, boardLabel?: string) {
  const { t } = usePipelineLabels(dark)
  const [wip, setWip] = useState(String(source.wip ?? ''))
  const [perAssignee, setIndividual] = useState(String(source.perAssignee ?? ''))
  const valid = (value: string) => !value || /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 1000000000
  const individualIssue = perAssignee && !assignee ? t('missingAssignee') : undefined
  return {
    dirty: useDialogChanges(wip, perAssignee),
    valid: valid(wip) && valid(perAssignee) && !individualIssue,
    values: { wip: Number(wip) || undefined, perAssignee: Number(perAssignee) || undefined },
    controls: <div className="grid gap-3 sm:grid-cols-2">
      <TextEntry dark={dark} label={boardLabel ?? t('wip')} required={false} value={wip} change={setWip}
        issue={!valid(wip) ? t('invalidLimit') : undefined} />
      <TextEntry dark={dark} label={t('perAssignee')} required={false} value={perAssignee} change={setIndividual}
        disabled={!assignee && !perAssignee} issue={individualIssue ?? (!valid(perAssignee) ? t('invalidLimit') : undefined)} />
    </div>,
  }
}

function fieldNames({ definition, graph, object }: Props, locale: string) {
  const names: Record<string, string> = {}
  for (const [key, { settings, type }] of Object.entries(definition.fields ?? {})) {
    if (key === graph.selector || settings?.archived || settings?.deleted || type === 'result') continue
    names[key] = definitionFieldCaption(object, definition, key, locale)
  }
  return names
}

function Settings(props: Props) {
  const { dark, graph, definition, onChange, close } = props
  const { t, locale } = usePipelineLabels(dark)
  const available = userFields(definition)
  const [complete, setComplete] = useState(graph.completeLabel ?? '')
  const [cancel, setCancel] = useState(graph.cancelLabel ?? '')
  const [assignee, select] = useState(graph.assignee ?? defaultAssignee(definition))
  const { valid, values, controls, dirty } = useLimits(dark, graph, assignee)
  const issue = !assignee && graph.stages.some(item => item.perAssignee)
  const names = fieldNames(props, locale)
  const apply = () => {
    onChange(writeGraph(definition, { ...graph, ...values, assignee,
      completeLabel: complete.trim() || undefined, cancelLabel: cancel.trim() || undefined }))
    close()
  }
  const tooLong = (label: string) => [...label.trim()].length > 120 ? t('invalidPipelineName') : undefined
  return <Editor {...props} title={t('settings')} dirty={useDialogChanges(complete, cancel, assignee) || dirty}
    apply={valid && !issue && !tooLong(complete) && !tooLong(cancel) ? apply : undefined}>
    <div className="grid gap-3 sm:grid-cols-2">
      <TextEntry dark={dark} label={t('completeLabel')} required={false} value={complete} change={setComplete} issue={tooLong(complete)} />
      <TextEntry dark={dark} label={t('cancelLabel')} required={false} value={cancel} change={setCancel} issue={tooLong(cancel)} />
    </div>
    {available.length > 0 && <Choice dark={dark} label={t('assignee')} value={assignee ?? '$none'} items={['$none', ...available]}
      display={key => key === '$none' ? t('none') : names[key] ?? key} change={key => select(key === '$none' ? undefined : key)} />}
    <p className="text-sm text-muted">{t(available.length ? 'assigneeHint' : 'createAssignee')}</p>
    {controls}
    {issue && <Alert tone="error" dark={dark} title={t('missingAssignee')} />}
  </Editor>
}

function Multiple({ dark, label, value = [], names, change, limit, placeholder }: {
  dark: boolean; label: string; value?: string[]; names: Record<string, string>; change: (next?: string[]) => void
  limit: number; placeholder?: string
}) {
  const { t } = usePipelineLabels(dark)
  const keys = new Set([...Object.keys(names), ...value])
  return <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum" label={label}>
    {control => <MultiChoiceControl {...control} items={[...keys]} itemLabels={names} value={value}
      width="full" placeholder={placeholder} removeLabel={t('remove')} emptyLabel={t('none')}
      onValueChange={items => { if (items.length <= limit) change(items.length ? items : undefined) }} />}
  </CrmField>
}

type FormProps = Props & { schema?: Schema; error: ReactNode }

function StageDialog({ editing, ...props }: FormProps & { editing: Extract<Selection, { type: 'stage' }> }) {
  const { key: stageKey, editCatalog } = editing
  const { dark, definition, graph, onChange, close } = props
  const { t, action, locale } = usePipelineLabels(dark)
  const choices = stageOptions(definition, graph.field, props.catalogs, locale)
  const { canAppend, locked } = pipelineOptions(definition, graph.field, props.catalogs, editCatalog)
  const available = choices.filter(option => option.active && !graph.stages.some(item => item.key === option.key))
  const existing = graph.stages.find(item => item.key === stageKey)
  const before = choices.find(option => option.key === stageKey)
  const [stage, update] = useState<Stage>(existing ?? { key: '', kind: 'normal' })
  const [chosen, select] = useState('$new')
  const [name, rename] = useState(before?.label ?? stageKey ?? '')
  const [color, recolor] = useState(before?.color ?? '')
  const [position, move] = useState(editing.position ?? (existing ? graph.stages.indexOf(existing) : Math.max(0, graph.stages.length - 2)))
  const fixed = !existing && chosen === '$new' ? !canAppend : locked(existing?.key ?? chosen)
  const assignee = graph.assignee ?? defaultAssignee(definition)
  const { controls, values, valid, dirty } = useLimits(dark, stage, assignee)
  const key = stage.key.trim()
  const unique = !!existing || !graph.stages.some(item => item.key === key) &&
    (chosen !== '$new' || !choices.some(option => option.key === key))
  const validKey = !!existing || chosen !== '$new' || optionKey.test(key)
  const ok = valid && key && unique && validKey && name.trim() && [...name.trim()].length <= 120
  const apply = () => {
    onChange(saveStage(definition, values.perAssignee ? { ...graph, assignee } : graph,
      { ...stage, key, ...values }, name.trim(), color, position, props.catalogs, locale, editCatalog))
    close()
  }
  const remove = () => {
    onChange(writeGraph(definition, removeStage(graph, key)))
    close()
  }
  return <Editor {...props} close={editing.cancel ?? close} title={t(existing ? 'editStage' : 'addStage')} apply={ok ? apply : undefined}
    dirty={useDialogChanges(stage, chosen, name, color, position) || dirty}
    remove={existing?.kind === 'normal' ? remove : undefined} detail={t('keepOption')}>
    {!existing && !!available.length && <Choice dark={dark} label={t('option')} value={!canAppend && chosen === '$new' ? '' : chosen}
      items={[...(canAppend ? ['$new'] : []), ...available.map(option => option.key)]}
      display={key => available.find(option => option.key === key)?.label ?? t('newOption')}
      change={key => {
        const item = available.find(option => option.key === key)
        select(key)
        update({ ...stage, key: item?.key ?? '' })
        rename(item?.label ?? '')
        recolor(item?.color ?? '')
      }} />}
    <div className="grid gap-3 sm:grid-cols-2">
      <TextEntry dark={dark} label={t('name')} value={name} change={rename} disabled={fixed} />
      <TextEntry dark={dark} label={t('key')} value={stage.key} disabled={!canAppend || !!existing || chosen !== '$new'}
        change={key => update({ ...stage, key })} issue={!unique ? t('invalidStage') : key && !validKey ? t('invalidPipelineKey') : undefined} />
      <Choice dark={dark} label={t('kind')} items={kinds.filter(kind => kind !== 'normal' || !existing || existing.kind === 'normal')}
        display={kind => t(kind as Stage['kind'])} value={stage.kind}
        change={kind => update({ ...stage, kind: z.enum(kinds).parse(kind) })} />
      <Choice dark={dark} label={t('position')} items={Array.from({ length: graph.stages.length + Number(!existing) }, (_, i) => String(i + 1))}
        value={String(position + 1)} change={key => move(Number(key) - 1)} />
    </div>
    {stage.kind !== 'normal' && stage.kind !== existing?.kind && <p className="text-sm text-muted">{t('roleHint')}</p>}
    {!fixed && <div className="flex items-end gap-3">
      <ColorIconField only="color" marker="dot" dark={dark} label={t('color')} color={color || undefined}
        onChange={({ color }) => recolor(color ?? '')} />
      <ButtonControl label={t('clearColor')} appearance={action} onClick={() => recolor('')} disabled={!color} />
    </div>}
    {editCatalog && !fixed && <p className="text-sm text-muted">{t('sharedStages')}</p>}
    {controls}
    <Multiple dark={dark} label={t('required')} names={fieldNames(props, locale)} limit={200}
      value={stage.required} change={required => update({ ...stage, required })} />
    {props.error}
    {(['entry', 'exit'] as const).map(key => <Conditions {...props} key={key} label={t(key)} value={stage[key]}
      change={value => update({ ...stage, [key]: value })} />)}
  </Editor>
}

function Roles({ dark, csrfToken, value, change }: Pick<Props, 'dark' | 'csrfToken'> & {
  value?: string[]; change: (roles?: string[]) => void
}) {
  const { t, action } = usePipelineLabels(dark)
  const { roles, names } = useRoleOptions(csrfToken)
  return <>
    <Multiple dark={dark} label={t('roles')} names={names} value={value} change={change} limit={100} placeholder={t('allRoles')} />
    {roles.isError && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="warning" title={t('roleError')} />
      <ButtonControl appearance={action} label={t('retry')} onClick={() => void roles.refetch()} />
    </div>}
    {roles.hasNextPage && <ButtonControl label={t('loadRoles')} appearance={action} disabled={roles.isFetching}
      onClick={() => void roles.fetchNextPage()} />}
  </>
}

function Processes({ dark, object, value = [], change }: Pick<Props, 'dark' | 'object'> & {
  value?: string[]; change: (keys?: string[]) => void
}) {
  const { t, action } = usePipelineLabels(dark)
  const { i18n } = useLingui()
  const subject = useSubject()
  const list = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'pipeline-processes', subject], initialPageParam: '',
    queryFn: async ({ pageParam, signal }) =>
      catalog.parse(await request('admin/workflows?limit=200' + (pageParam ? '&cursor=' + pageParam : ''),
        { method: 'GET' }, signal)),
    getNextPageParam: result => result.nextCursor,
  })
  // An unpublished draft may have a different trigger, title and target.
  const names = Object.fromEntries((list.data?.pages ?? []).flatMap(page => page.items
    .filter(item => item.published > 0 && item.pipeline && item.publishedObject === object)
    .map(item => [item.key, item.publishedLabel ? item.publishedLabel + ' · ' + item.key : item.key])))
  const unavailable = value.filter(key => !Object.hasOwn(names, key))
  return <>
    <Multiple dark={dark} label={t('hooks')} names={names} value={value} change={change} limit={30} />
    <ButtonControl label={i18n._('workflows.new')} leading={<IconPlus />} appearance={action} nativeButton={false}
      render={<a href={'/crm/workflows?new=1&pipelineObject=' + encodeURIComponent(object)} target="_blank" rel="noopener" />} />
    {list.isError ? <div className="flex items-center gap-2">
      <Alert dark={dark} tone="warning" title={t('processError')} />
      <ButtonControl appearance={action} label={t('retry')} onClick={() => void list.refetch()} />
    </div> : list.hasNextPage ?
      <ButtonControl label={t('loadProcesses')} appearance={action} disabled={list.isFetching}
        onClick={() => void list.fetchNextPage()} /> :
      !list.isPending && unavailable.length > 0 && <Alert dark={dark} tone="warning" title={t('unavailableProcesses')}
        description={unavailable.join(', ')} />}
    <p className="text-sm text-muted">{t('hookHint')}</p>
  </>
}

function TransitionDialog({ editing, ...props }: FormProps & { editing: Extract<Selection, { type: 'edge' }> }) {
  const { dark, definition, graph, onChange, close } = props
  const { t, locale } = usePipelineLabels(dark)
  const existing = editing.index === undefined ? undefined : graph.transitions[editing.index]
  const [item, update] = useState(existing ?? { from: editing.from ?? '', to: editing.to ?? '' })
  const [effects, setEffects] = useState<DraftEffect[]>(() =>
    existing?.effects?.map(effect => ({ id: crypto.randomUUID(), effect })) ?? [])
  const names = new Map(stageOptions(definition, graph.field, props.catalogs, locale).map(option => [option.key, option.label]))
  const keys = graph.stages.map(stage => stage.key)
  const validEdge = canLink(graph, item.from, item.to, editing.index)
  const validEffects = effects.every(({ effect, issue }) => !issue && effect.field && (effect.kind !== 'set' || effect.value != null))
  function save(remove: boolean) {
    const transitions = graph.transitions.slice()
    if (remove) transitions.splice(editing.index!, 1)
    else transitions[editing.index ?? transitions.length] = {
      ...item,
      effects: effects.length ? effects.map(draft => draft.effect) : undefined,
    }
    onChange(writeGraph(definition, { ...graph, transitions }))
    close()
  }
  return <Editor {...props} title={t(existing ? 'editEdge' : 'addEdge')} dirty={useDialogChanges(item, effects)}
    remove={existing ? () => save(true) : undefined}
    apply={validEdge && validEffects ? () => save(false) : undefined}>
    <div className="grid gap-3 sm:grid-cols-2">
      {(['from', 'to'] as const).map(key =>
        <Choice key={key} dark={dark} label={t(key)} items={keys} value={item[key]} display={key => names.get(key) ?? key}
          change={value => update({ ...item, [key]: value })} />)}
    </div>
    {existing && <Toggle dark={dark} label={t('allowEdge')} checked={!item.disabled}
      change={allowed => update({ ...item, disabled: !allowed || undefined })} />}
    {item.from && item.to && !validEdge && <Alert dark={dark} tone="error" title={t('invalidEdge')} />}
    <Multiple dark={dark} label={t('required')} names={fieldNames(props, locale)} limit={200}
      value={item.required} change={required => update({ ...item, required })} />
    <Roles {...props} value={item.roles} change={roles => update({ ...item, roles })} />
    <Processes {...props} value={item.hooks} change={hooks => update({ ...item, hooks })} />
    {props.error}
    <PipelineEffects {...props} effects={effects} change={setEffects} names={fieldNames(props, locale)} />
  </Editor>
}
