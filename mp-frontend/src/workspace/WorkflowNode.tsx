import { IconPlus, IconTrash } from '@tabler/icons-react'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Choice } from './BuilderFields'
import { useSubject } from './runtime'
import { label, type CatalogItem } from './schema'
import {
  BindingField, Bindings, BindingSources, describeStep, Entry, Multiple, ObjectChoice, OptionalChoice,
  ParameterFields, ProcessChoice, useObjectFields, useWorkflowLabels,
} from './WorkflowFields'
import { WorkflowTargets } from './WorkflowTargets'
import { WorkflowIntegration } from './WorkflowIntegration'
import { availableReferences, branching, newCommand, operations, type Binding, type Command, type Definition, type Step } from './workflow-model'

type Props = { dark: boolean; items: CatalogItem[] }

// Insets belong to each field, so the 640px inspector has four 160px tracks.
const grid = 'grid min-w-0 grid-cols-2 items-start @min-[600px]/inspector:grid-cols-4 *:col-span-2 *:min-w-0 *:p-[5px]'

function WorkflowCommand({ dark, items, command, change }: Props & { command: Command; change: (command: Command) => void }) {
  const { w, problem } = useWorkflowLabels(dark)
  const edit = (patch: Partial<Command>) => change({ ...command, ...patch })
  const schema = useObjectFields(command.object)
  const fields = schema.data?.fields ?? {}
  const keys = Object.keys(fields)
  const relation = command.op === 'link' || command.op === 'unlink'
  const options = new Map(keys.filter(key => command.op === 'create' ? fields[key].create : fields[key].update)
    .map(key => [key, label(key, fields[key])]))
  const targets = fields[command.field ?? '']?.targets ?? []
  return <div className={grid}>
    <Choice dark={dark} label={w('operation')} items={operations} value={command.op} display={w}
      change={op => change(newCommand(command.object, operations.find(value => value === op)))} />
    <ObjectChoice dark={dark} items={items} value={command.object} change={object => edit({ object })} />
    {schema.error && <Alert tone="error" dark={dark} title={problem(schema.error)} />}
    {command.op !== 'create' && <>
      <BindingField dark={dark} label={w('id')} value={command.id} change={id => edit({ id })} />
      <BindingField dark={dark} label={w('version')} value={command.version} change={version => edit({ version })} />
    </>}
    {relation ? <>
      <Choice dark={dark} label={w('relation')} items={keys.filter(key => fields[key].targets?.length)}
        display={key => label(key, fields[key])} value={command.field ?? ''}
        change={field => edit({ field, targetObject: fields[field].targets?.[0] })} />
      <Choice dark={dark} label={w('targetObject')} items={targets} display={key => items.find(item => item.object === key)?.label || key}
        value={command.targetObject ?? ''}
        change={targetObject => edit({ targetObject })} />
      <BindingField dark={dark} label={w('targetId')} value={command.targetId} change={targetId => edit({ targetId })} />
    </> : command.op !== 'delete' && <>
      {command.op === 'transition' && <Entry dark={dark} label={w('to')} value={command.to ?? ''} change={to => edit({ to })} />}
      <div className="col-span-full!"><Bindings dark={dark} value={command.values ?? {}} options={options} change={values => edit({ values })} /></div>
    </>}
  </div>
}

function Assignment({ dark, csrfToken, value, change }: {
  dark: boolean; csrfToken: string; value?: Binding; change: (value: Binding) => void
}) {
  const { w, action } = useWorkflowLabels(dark)
  const subject = useSubject()
  const mode = value && 'ref' in value && value.ref === 'context.actor' ? 'actor' :
    value && 'literal' in value ? 'user' : 'binding'
  return <>
    <Choice dark={dark} label={w('assignment')} items={['actor', 'user', 'binding']} display={w} value={mode}
      change={choice => change(choice === 'user' ? { literal: '' } : { ref: choice === 'actor' ? 'context.actor' : '' })} />
    {mode === 'user' && <>
      <WorkflowTargets dark={dark} csrfToken={csrfToken} label={w('assignee')} object="User" multiple={false}
        disabled={false} value={value && 'literal' in value ? value.literal : undefined} change={ids => change({ literal: ids[0] ?? '' })} />
      {subject && <ButtonControl label={w('assignSelf')} appearance={action} onClick={() => change({ literal: subject })} />}
    </>}
    {mode === 'binding' && <BindingField dark={dark} label={w('assignee')} value={value} change={change} />}
  </>
}

export function WorkflowNode({ dark, csrfToken, items, definition, name, current, change, remove }: Props & {
  csrfToken: string; definition: Definition; name: string; current: string; change: (value: Step) => void; remove: () => void
}) {
  const { w, action, problem } = useWorkflowLabels(dark)
  const node = definition.nodes[name]
  const { kind } = node
  const edit = (patch: Partial<Step>) => change({ ...node, ...patch })
  const schema = useObjectFields(kind === 'read' ? node.object || '' : '')
  const fields = schema.data?.fields ?? {}
  const keys = Object.keys(definition.nodes).filter(key => key !== name)
  const commands = node.commands ?? []
  const singleCommand = kind === 'command'
  const sources = availableReferences(definition, name)
  const display = (key: string) => describeStep(definition, key, w)
  return <BindingSources.Provider value={sources}><section className={grid}>
    <h3 className="col-span-full! font-semibold wrap-anywhere">{display(name)}</h3>
    {kind !== 'end' && <OptionalChoice dark={dark} label={w(branching(kind) ? 'yes' : 'next')}
      value={node.next ?? ''} change={key => edit({ next: key || undefined })} items={keys} display={display} />}
    {branching(kind) && <OptionalChoice dark={dark} label={w('no')}
      value={node.else ?? ''} change={key => edit({ else: key || undefined })} items={keys} display={display} />}
    {kind === 'condition' && <div className="col-span-full!">
      <BindingField dark={dark} label={w('test')} value={node.test ?? { expression: '' }} change={test => edit({ test })} />
    </div>}
    {kind === 'wait' && <Entry dark={dark} label={w('seconds')} value={node.seconds?.toString() ?? ''}
      change={text => { if (/^\d*$/.test(text)) edit({ seconds: text ? Number(text) : undefined }) }} />}
    {(kind === 'form' || kind === 'approval') && <>
      <Assignment dark={dark} csrfToken={csrfToken} value={node.assignee} change={assignee => edit({ assignee })} />
      <div className="@min-[600px]/inspector:col-span-3!">
        <Entry dark={dark} label={w('taskTitle')} value={node.task?.title ?? ''}
          change={title => edit({ task: { ...node.task, title } })} />
      </div>
      <div className="col-span-full!">
        <Entry dark={dark} label={w('taskDescription')} multiline value={node.task?.description ?? ''}
          change={description => edit({ task: { ...node.task, description } })} />
      </div>
      {kind === 'approval' && <>
        <Entry dark={dark} label={w('approveLabel')} value={node.task?.approve ?? ''}
          change={approve => edit({ task: { ...node.task, approve } })} />
        <Entry dark={dark} label={w('rejectLabel')} value={node.task?.reject ?? ''}
          change={reject => edit({ task: { ...node.task, reject } })} />
      </>}
    </>}
    {kind === 'form' && <div className="col-span-full!">
      <ParameterFields dark={dark} value={node.form ?? {}} change={form => edit({ form })} />
    </div>}
    {kind === 'read' && <>
      <ObjectChoice dark={dark} items={items} value={node.object ?? ''} change={object => edit({ object, fields: [] })} />
      <BindingField dark={dark} label={w('id')} value={node.id} change={id => edit({ id })} />
      {schema.error && <Alert tone="error" dark={dark} title={problem(schema.error)} />}
      <div className="col-span-full!">
        <Multiple dark={dark} label={w('fields')} items={Object.keys(fields)} value={node.fields ?? []}
          display={key => label(key, fields[key])} change={fields => edit({ fields })} />
      </div>
    </>}
    {kind === 'foreach' && <>
      <BindingField dark={dark} label={w('items')} value={node.items} change={items => edit({ items })} />
      <Entry dark={dark} label={w('limit')} value={node.limit?.toString() ?? ''}
        change={text => { if (/^\d*$/.test(text)) edit({ limit: text ? Number(text) : undefined }) }} />
    </>}
    {(kind === 'call' || kind === 'foreach') && <ProcessChoice dark={dark} current={current} label={w('process')} value={node.process ?? ''}
      change={process => edit({ process: process || undefined })} />}
    {kind === 'http' && <WorkflowIntegration dark={dark} outgoing value={node.destination}
      change={destination => edit({ destination })} />}
    {(kind === 'call' || kind === 'foreach' || kind === 'http') &&
      <BindingSources.Provider value={kind === 'foreach' ? [...sources, 'loop.item'] : sources}>
        <div className="col-span-full!">
          <Bindings dark={dark} value={node.with ?? {}} change={bindings => edit({ with: bindings })} />
        </div>
      </BindingSources.Provider>}
    {(singleCommand || kind === 'compound-command') && <>
      {commands.map((command, i) => <div key={i} className="col-span-full! border-y border-divider p-0!">
        <WorkflowCommand dark={dark} command={command} items={items.filter(item => item.object !== 'User')}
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
