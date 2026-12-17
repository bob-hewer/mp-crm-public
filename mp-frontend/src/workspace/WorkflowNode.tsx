import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useContext, useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Choice } from './BuilderFields'
import { useSubject } from './runtime'
import { label, options as fieldOptions, type CatalogItem, type FieldInfo, type Schema } from './schema'
import { taskSections } from './task-model'
import {
  BindingField, Bindings, BindingSources, describeStep, Entry, inspectorGrid, ObjectChoice, OptionalChoice,
  ParameterFields, ProcessChoice, Toggle, useObjectFields, useWorkflowLabels,
} from './WorkflowFields'
import { WorkflowTargets } from './WorkflowTargets'
import { WorkflowIntegration } from './WorkflowIntegration'
import { TypedBinding, WorkflowComparison } from './WorkflowComparison'
import { RecordBinding, WorkflowRead } from './WorkflowRead'
import { availableReferences, branching, newCommand, operations, stepBlock, type Location, type Binding, type Command, type Definition, type Step } from './workflow-model'

type Props = { dark: boolean; items: CatalogItem[] }

type TaskSource = NonNullable<Command['taskSource']>

function TaskLocation({ dark, csrfToken, items, source, change }: Props & {
  csrfToken: string; source: TaskSource; change: (source?: TaskSource) => void
}) {
  const { w } = useWorkflowLabels(dark)
  const crm = items.filter(item => item.tasksEnabled && !item.serviceOnly)
  const list = source.listId ? 'taskList' : source.crmObject ? 'taskObject' : 'anyList'
  const board = !source.boardId ? 'anyBoard' :
    'json' in source.boardId && source.boardId.json === 'null' ? 'backlog' : 'taskBoard'
  const edit = (patch: TaskSource) => {
    const next = { ...source, ...patch }
    change(next.listId || next.crmObject || next.boardId ? next : undefined)
  }
  return <>
    <Choice dark={dark} label={w('sourceList')} items={['anyList', 'taskList', ...(crm.length || source.crmObject ? ['taskObject'] : [])]}
      value={list} display={w} change={mode => edit({
        listId: mode === 'taskList' ? { literal: '' } : undefined,
        crmObject: mode === 'taskObject' ? crm[0]?.object : undefined,
      })} />
    {source.listId && <RecordBinding dark={dark} csrfToken={csrfToken} label={w('taskList')} object="TaskList"
      value={source.listId} change={listId => edit({ listId })} />}
    {source.crmObject && <Choice dark={dark} label={w('taskObject')} items={crm.map(item => item.object)}
      display={key => crm.find(item => item.object === key)?.label || key} value={source.crmObject}
      change={crmObject => edit({ crmObject })} />}
    <Choice dark={dark} label={w('sourceBoard')} items={['anyBoard', 'backlog', 'taskBoard']} value={board} display={w}
      change={mode => edit({ boardId: mode === 'taskBoard' ? { literal: '' } : mode === 'backlog' ? { json: 'null' } : undefined })} />
    {board === 'taskBoard' && <RecordBinding dark={dark} csrfToken={csrfToken} label={w('taskBoard')} object="TaskBoard"
      value={source.boardId} change={boardId => edit({ boardId })} />}
  </>
}

function WorkflowCommand({ dark, csrfToken, items, command, single, change }: Props & {
  csrfToken: string; command: Command; single: boolean; change: (command: Command) => void
}) {
  const { w, problem } = useWorkflowLabels(dark)
  const { keys: sources } = useContext(BindingSources)
  const edit = (patch: Partial<Command>) => change({ ...command, ...patch })
  const schema = useObjectFields(command.object)
  const fields = schema.data?.fields ?? {}
  const keys = Object.keys(fields)
  const relation = command.op === 'link' || command.op === 'unlink'
  const canAsk = (values: Command['values']) => single && command.object === 'Task' && command.op === 'update'
    && !!(values?.listId || values?.boardId || values?.taskTypeId)
  // Reads select logical fields, but a write needs each wire attribute.
  // Collections keep their shared key. Derived relation labels are never sent.
  const options = new Map<string, string>()
  const inputs: Record<string, FieldInfo> = {}
  const groups = command.object === 'Task' ? new Map<string, string[]>() : undefined
  for (const key of keys) {
    const field = fields[key]
    if (!(command.op === 'create' ? field.create : field.update)) continue
    const attrs = field.attributes.filter(attr => !field.relation || attr.role !== 'name')
    const entries = field.multiple ? [{ name: key, input: field }] :
      attrs.map(attr => ({ name: attr.key, input: { ...field, attributes: [attr] } }))
    const group = taskSections.schedule.includes(key) ? w('taskSchedule') :
      taskSections.move.includes(key) ? w('taskMove') : w('taskFields')
    for (const { name, input } of entries) {
      inputs[name] = input
      options.set(name, label(key, field) + (entries.length > 1 ? ' · ' + name : ''))
      if (groups) groups.set(group, [...groups.get(group) ?? [], name])
    }
  }
  const stages = new Map(schema.data?.pipelines?.flatMap(graph => {
    const choices = fields[graph.field] ? fieldOptions(fields[graph.field]) : []
    return graph.stages.map(key => [key, choices.find(choice => choice.key === key)?.label || key] as const)
  }))
  const targets = fields[command.field ?? '']?.targets ?? []
  return <div className={inspectorGrid}>
    <Choice dark={dark} label={w('operation')} items={operations} value={command.op} display={w}
      change={op => change(newCommand(command.object, operations.find(value => value === op)))} />
    <ObjectChoice dark={dark} items={items} value={command.object} change={object => change(newCommand(object, command.op))} />
    {schema.error && <Alert tone="error" dark={dark} title={problem(schema.error)} />}
    {command.op !== 'create' && <>
      <RecordBinding dark={dark} csrfToken={csrfToken} object={command.object} trash={command.op === 'restore'}
        label={w(command.op === 'restore' ? 'selectTrash' : 'id')} value={command.id} change={(id, revision) => {
          const paired = 'ref' in id && id.ref.endsWith('.id') ? id.ref.slice(0, -3) + '.version' : undefined
          const version = revision ? { json: String(revision) } : paired && sources.includes(paired) ? { ref: paired } : undefined
          edit({ id, version })
        }} />
      <BindingField dark={dark} label={w('version')} kind="integer" value={command.version} change={version => edit({ version })} />
    </>}
    {relation ? <>
      <Choice dark={dark} label={w('relation')} items={keys.filter(key => fields[key].targets?.length)}
        display={key => label(key, fields[key])} value={command.field ?? ''}
        change={field => edit({ field, targetObject: fields[field].targets?.[0], targetId: undefined })} />
      <Choice dark={dark} label={w('targetObject')} items={targets} display={key => items.find(item => item.object === key)?.label || key}
        value={command.targetObject ?? ''}
        change={targetObject => edit({ targetObject, targetId: undefined })} />
      <RecordBinding dark={dark} csrfToken={csrfToken} object={command.targetObject}
        label={w('targetId')} value={command.targetId} change={targetId => edit({ targetId })} />
    </> : command.op !== 'delete' && command.op !== 'restore' && <>
      {command.op === 'update' && command.object === 'Task' &&
        <TaskLocation dark={dark} csrfToken={csrfToken} items={items} source={command.taskSource ?? {}}
          change={taskSource => edit({ taskSource })} />}
      {command.op === 'transition' && <OptionalChoice dark={dark} label={w('to')} value={command.to ?? ''}
        items={[...stages.keys()]} display={key => stages.get(key) || key} change={to => edit({ to })} />}
      <div className="col-span-full!"><Bindings dark={dark} csrfToken={csrfToken} groups={groups}
        value={command.values ?? {}} options={options} fields={inputs}
        change={values => edit({ values, moveResponsible: canAsk(values) ? command.moveResponsible : undefined })} /></div>
      {canAsk(command.values) && <>
        <Choice dark={dark} label={w('moveConflict')} items={['moveDefault', 'moveSelected']} display={w}
          value={command.moveResponsible ? 'moveSelected' : 'moveDefault'}
          change={choice => edit({ moveResponsible: choice === 'moveSelected' ? { literal: '' } : undefined })} />
        {command.moveResponsible && <RecordBinding dark={dark} csrfToken={csrfToken} object="User" label={w('moveResponsible')}
          value={command.moveResponsible} change={moveResponsible => edit({ moveResponsible })} />}
      </>}
    </>}
  </div>
}

const requestHeaders = ['Accept-Language', 'Content-Language', 'X-Correlation-ID', 'X-Request-ID']

function WorkflowRequest({ dark, node, edit }: { dark: boolean; node: Step; edit: (patch: Partial<Step>) => void }) {
  const { w, action } = useWorkflowLabels(dark)
  const { http = {} } = node
  const headers = http.headers ?? {}
  const available = requestHeaders.filter(key => !Object.hasOwn(headers, key))
  const [previousBody, saveBody] = useState<Binding>()
  const [properties, saveProperties] = useState<Step['with']>()
  function update(patch: Step['http'], values = node.with) {
    const options = { ...http, ...patch }
    edit({ http: options.timeoutSeconds || options.headers || options.body ? options : undefined, with: options.body ? undefined : values })
  }
  return <>
    <WorkflowIntegration dark={dark} outgoing value={node.destination} change={destination => edit({ destination })} />
    <Entry dark={dark} label={w('httpTimeout')} value={http.timeoutSeconds?.toString() ?? ''} placeholder="8"
      change={text => { if (/^[1-8]?$/.test(text)) update({ timeoutSeconds: text ? Number(text) : undefined }) }} />
    <Choice dark={dark} label={w('httpBodyMode')} items={['httpProperties', 'httpJson']} value={http.body ? 'httpJson' : 'httpProperties'}
      display={w} change={mode => {
        if (mode === 'httpJson') {
          saveProperties(node.with)
          update({ body: previousBody ?? { json: '{}' } })
        } else {
          saveBody(http.body)
          update({ body: undefined }, properties)
        }
      }} />
    <div className="col-span-full!">
      {http.body ? <BindingField dark={dark} kind="json" label={w('httpBody')} value={http.body}
        change={body => update({ body })} /> :
        <Bindings dark={dark} value={node.with ?? {}} change={bindings => edit({ with: bindings })} />}
    </div>
    {Object.entries(headers).map(([name, value]) => <div key={name} className="flex items-start gap-1">
      <div className="min-w-0 flex-1">
        <BindingField dark={dark} label={name} value={value}
          change={entry => update({ headers: { ...headers, [name]: entry } })} />
      </div>
      <ButtonControl label={w('remove') + ' ' + name} appearance={action} iconOnly leading={<IconTrash />}
        onClick={() => {
          const next = { ...headers }
          delete next[name]
          update({ headers: Object.keys(next).length ? next : undefined })
        }} />
    </div>)}
    {!!available.length && <Choice dark={dark} label={w('addHttpHeader')} items={available} value=""
      change={key => update({ headers: { ...headers, [key]: { literal: '' } } })} />}
  </>
}

function Assignment({ dark, csrfToken, value, change }: {
  dark: boolean; csrfToken: string; value?: Binding; change: (value: Binding) => void
}) {
  const { w, action } = useWorkflowLabels(dark)
  const subject = useSubject()
  return <>
    <BindingField dark={dark} label={w('assignee')} value={value} change={change}
      literal={control => <WorkflowTargets control={control} dark={dark} csrfToken={csrfToken} object="User" multiple={false}
        disabled={false} value={value && 'literal' in value ? value.literal : undefined} change={ids => change({ literal: ids[0] ?? '' })} />} />
    {subject && value && 'literal' in value &&
      <ButtonControl label={w('assignSelf')} appearance={action} onClick={() => change({ literal: subject })} />}
  </>
}

function bindingSources(definition: Definition, name: string, inherited?: string[],
  locations?: Map<string, Location>, schemas?: Map<string, Schema | undefined>) {
  const sources = availableReferences(definition, name, inherited)
  const kinds = new Map<string, string>([
    ['context.actor', 'uuid'], ['context.id', 'uuid'], ['context.version', 'integer'], ['context.ids', 'uuid[]'],
    ['context.from', 'text'], ['context.to', 'text'], ['loop.index', 'integer'],
  ])
  for (const [key, input] of Object.entries(definition.parameters ?? {})) kinds.set('input.' + key, input.kind)
  const owner = locations?.get(name)?.owner
  const loopItems = owner && locations?.get(owner)?.step.items
  const loopRef = loopItems && 'ref' in loopItems ? loopItems.ref : undefined
  for (const [id, { step }] of locations ?? []) {
    for (const [key, input] of Object.entries(step.form ?? {})) kinds.set(id + '.' + key, input.kind)
    if (step.kind === 'approval') {
      kinds.set(id + '.approved', 'boolean')
      kinds.set(id + '.comment', 'text')
    }
    if (step.kind !== 'read' && !step.commands) continue
    if (step.query) {
      kinds.set(id + '.ids', 'uuid[]')
      kinds.set(id + '.items', 'json[]')
      kinds.set(id + '.count', 'integer')
      kinds.set(id + '.total', 'integer')
      if (loopRef !== id + '.items') continue
    }
    const row = step.query ? 'loop.item' : id
    kinds.set(row + '.id', 'uuid')
    kinds.set(row + '.version', 'integer')
    if (!step.object) continue
    for (const key of step.fields ?? []) {
      const prefix = row + '.' + key
      if (!sources.includes(prefix)) continue
      const field = schemas?.get(step.object)?.fields[key]
      if (!field) continue
      const kind = field.relation || field.attributes.length !== 1 ? 'json' : field.attributes[0].kind
      if (kind !== 'result') kinds.set(prefix, kind + (field.multiple ? '[]' : ''))
      // Only fixed-target relations expose stable IDs alongside the logical field.
      if (field.relation === 'one' || field.relation === 'many') {
        const one = field.relation === 'one'
        const ref = prefix + (one ? '.id' : '.ids')
        sources.push(ref)
        kinds.set(ref, one ? 'uuid' : 'uuid[]')
      }
    }
  }
  if (loopRef) {
    const collection = kinds.get(loopRef)
    if (collection?.endsWith('[]')) kinds.set('loop.item', collection.slice(0, -2))
    const [source, key] = loopRef.split('.')
    const input = source === 'input' ? definition.parameters?.[key] : locations?.get(source)?.step.form?.[key]
    for (const [column, field] of Object.entries(input?.columns ?? {})) kinds.set('loop.item.' + column, field.kind)
  }
  return { keys: sources, kinds }
}

export function WorkflowNode({ dark, csrfToken, items, definition, name, current, change, remove, inherited, canCreate, onAddToLoop, convertLoop, locations, schemas }: Props & {
  csrfToken: string; definition: Definition; name: string; current: string; change: (value: Step) => void; remove: () => void
  locations?: Map<string, Location>; schemas?: Map<string, Schema | undefined>
  inherited?: string[]; canCreate?: boolean; onAddToLoop?: () => void; convertLoop?: () => void
}) {
  const { w, action } = useWorkflowLabels(dark)
  const node = definition.nodes[name]
  const { kind } = node
  const edit = (patch: Partial<Step>) => change({ ...node, ...patch })
  const keys = Object.keys(definition.nodes).filter(key => key !== name)
  const commands = node.commands ?? []
  const singleCommand = kind === 'command'
  const { keys: sources, kinds } = bindingSources(definition, name, inherited, locations, schemas)
  const [actor, saveActor] = useState<Binding>()
  const [call, saveCall] = useState<Pick<Step, 'process' | 'with'>>({})
  const display = (key: string) => describeStep(definition, key, w)
  const typed = singleCommand || kind === 'compound-command' || kind === 'read'
  return <BindingSources.Provider value={{ keys: sources, kinds: typed ? kinds : undefined }}><section className={inspectorGrid}>
    <div className="col-span-full!">
      <Entry dark={dark} label={w('stepLabel')} value={node.label ?? ''} placeholder={w(stepBlock(node))}
        maxLength={120} change={label => edit({ label: label || undefined })} />
    </div>
    {kind !== 'end' && <OptionalChoice dark={dark} label={w(branching(kind) ? 'yes' : 'next')}
      value={node.next ?? ''} change={key => edit({ next: key || undefined })} items={keys} display={display} />}
    {branching(kind) && <OptionalChoice dark={dark} label={w('no')}
      value={node.else ?? ''} change={key => edit({ else: key || undefined })} items={keys} display={display} />}
    {kind === 'condition' && <WorkflowComparison dark={dark} node={node} edit={edit} />}
    {kind === 'end' && !inherited && <>
      <TypedBinding dark={dark} label={w('returnValue')} value={node.result} change={result => edit({ result })} />
      {node.result && <ButtonControl label={w('clearResult')} appearance={action} onClick={() => edit({ result: undefined })} />}
    </>}
    {kind === 'wait' && <Entry dark={dark} label={w('seconds')} value={node.seconds?.toString() ?? ''}
      change={text => { if (/^\d*$/.test(text)) edit({ seconds: text ? Number(text) : undefined }) }} />}
    {(kind === 'form' || kind === 'approval') && <>
      {kind === 'form' && <Choice dark={dark} label={w('deliveryMode')} items={['task', 'inline']} value={node.delivery ?? 'task'}
        display={key => w(key === 'inline' ? 'deliveryInline' : 'deliveryTask')} change={key => {
          if (key === 'inline') {
            saveActor(node.assignee)
            edit({ delivery: 'inline', assignee: undefined })
          } else edit({ delivery: 'task', assignee: actor ?? { ref: 'context.actor' } })
        }} />}
      {node.delivery !== 'inline' &&
        <Assignment dark={dark} csrfToken={csrfToken} value={node.assignee} change={assignee => edit({ assignee })} />}
      <div className="@min-[600px]/inspector:col-span-3!">
        <Entry dark={dark} label={w('taskTitle')} value={node.task?.title ?? ''}
          change={title => edit({ task: { ...node.task, title } })} />
      </div>
      <div className="col-span-full!">
        <Entry dark={dark} label={w('taskDescription')} multiline value={node.task?.description ?? ''}
          change={description => edit({ task: { ...node.task, description } })} />
      </div>
      <Toggle dark={dark} label={w('useTemplate')} value={!!node.task?.template}
        change={template => edit({ task: { ...node.task, template } })} />
      {node.task?.template && (['title', 'description'] as const).map(field =>
        <Choice key={field} dark={dark} label={w(field === 'title' ? 'insertIntoTitle' : 'insertIntoDescription')}
          items={sources} value="" change={ref => {
            const previous = node.task?.[field] ?? ''
            edit({ task: { ...node.task, [field]: previous + (previous && !/\s$/.test(previous) ? ' ' : '') + '{{' + ref + '}}' } })
          }} />)}
      {kind === 'approval' && <>
        <Toggle dark={dark} label={w('approveAllowed')} value={node.task?.decision !== 'reject'}
          change={enabled => edit({ task: { ...node.task, decision: enabled ? undefined : 'reject' } })} />
        <Toggle dark={dark} label={w('rejectAllowed')} value={node.task?.decision !== 'approve'}
          change={enabled => edit({ task: { ...node.task, decision: enabled ? undefined : 'approve' } })} />
        <Entry dark={dark} label={w('approveLabel')} value={node.task?.approve ?? ''}
          disabled={node.task?.decision === 'reject'}
          change={approve => edit({ task: { ...node.task, approve } })} />
        <Entry dark={dark} label={w('rejectLabel')} value={node.task?.reject ?? ''}
          disabled={node.task?.decision === 'approve'}
          change={reject => edit({ task: { ...node.task, reject } })} />
      </>}
    </>}
    {(kind === 'form' || kind === 'approval') && <div className="col-span-full!">
      <ParameterFields dark={dark} objects={items} value={node.form ?? {}} change={form => edit({ form })}
        reserved={kind === 'approval' ? ['approved', 'comment'] : undefined} />
    </div>}
    {kind === 'read' && <WorkflowRead dark={dark} csrfToken={csrfToken} items={items} node={node} edit={edit} />}
    {kind === 'foreach' && <>
      <BindingField dark={dark} label={w('items')} kind="json" value={node.items} change={items => edit({ items })} />
      <Entry dark={dark} label={w('limit')} value={node.limit?.toString() ?? ''}
        change={text => { if (/^\d*$/.test(text)) edit({ limit: text ? Number(text) : undefined }) }} />
      {convertLoop && <ButtonControl label={w('inlineLoop')} appearance={action} onClick={convertLoop} />}
      {node.body && onAddToLoop && <ButtonControl label={w('addToLoop')} appearance={action} leading={<IconPlus />} onClick={onAddToLoop} />}
    </>}
    {(kind === 'call' || kind === 'foreach' && !node.body) &&
      <BindingSources.Provider value={{ keys: kind === 'foreach' ? [...sources, 'loop.item'] : sources }}>
        {kind === 'call' && <Choice dark={dark} label={w('callMode')} items={['inputs', 'context']} value={node.mode ?? 'inputs'}
          display={key => w(key === 'context' ? 'modeContext' : 'modeInputs')} change={key => {
            saveCall({ process: node.process, with: node.with })
            edit({ mode: key === 'context' ? 'context' : 'inputs', process: call.process, with: key === 'context' ? undefined : call.with })
          }} />}
        <ProcessChoice dark={dark} csrfToken={csrfToken} current={current} label={w('process')} value={node.process ?? ''}
          context={node.mode === 'context' ? definition : undefined}
          create={canCreate ? { object: definition.object, objects: items } : undefined}
          change={process => edit({ process: process || undefined })}
          bindings={node.with ?? {}} update={bindings => edit({ with: bindings })} />
      </BindingSources.Provider>}
    {kind === 'http' && <WorkflowRequest dark={dark} node={node} edit={edit} />}
    {(singleCommand || kind === 'compound-command') && <>
      {commands.map((command, i) => <div key={i} className="col-span-full! border-y border-divider p-0!">
        <WorkflowCommand dark={dark} csrfToken={csrfToken} command={command} single={singleCommand} items={items.filter(item => item.object !== 'User')}
          change={item => edit({ commands: commands.map((current, index) => index === i ? item : current) })} />
        {commands.length > 1 && <ButtonControl label={w('removeCommand')} appearance={action}
          onClick={() => edit({ commands: commands.filter((_, index) => index !== i) })} />}
      </div>)}
      {commands.length < (singleCommand ? 1 : 32) &&
        <ButtonControl label={w('addCommand')} appearance={action} leading={<IconPlus />}
          onClick={() => edit({ commands: [...commands, newCommand(definition.object)] })} />}
    </>}
    <div className="col-span-full!">
      <ButtonControl label={w('removeStep')} appearance={action} leading={<IconTrash />} onClick={remove} />
    </div>
  </section></BindingSources.Provider>
}
