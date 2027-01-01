import { lazy, Suspense, useContext, useRef, useState, type ReactNode } from 'react'
import { z } from 'zod'
import type { RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CardPriority } from '../ui/card/CardPriority'
import { CardSchedule } from '../ui/card/CardSchedule'
import { CardTags } from '../ui/card/CardTags'
import { CrmField } from '../ui/CrmField'
import { ExpressionMenu } from '../ui/ExpressionMenu'
import { expressionInsertion, type ExpressionItem, type ExpressionLeaf } from '../ui/expression'
import { Modal } from '../ui/Modal'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Choice } from './BuilderFields'
import { cardSchedule } from './card-schedule'
import { useExpressionCatalog } from './expression-catalog'
import { useInputLabels } from './input-labels'
import { PreferencesContext } from './preferences'
import { editableDocument } from './RecordDocument'
import { useSubject } from './runtime'
import { label, options } from './schema'
import { useTagCatalog } from './tag-catalog'
import type { ComparisonSource } from './WorkflowComparison'
import { BindingField, BindingSources, Entry, Toggle, useObjectFields, useWorkflowLabels } from './WorkflowFields'
import { referenceMenu } from './workflow-labels'
import type { Binding, Step } from './workflow-model'
import { WorkflowTargets } from './WorkflowTargets'

const RichTextControl = lazy(async () => ({ default: (await import('../ui/RichTextControl')).RichTextControl }))
type Props = {
  dark: boolean; csrfToken: string; node: Step; change: (value: Pick<Step, 'assignee' | 'task'>) => void
  kinds: Map<string, string>; targets: Map<string, ComparisonSource>
}
type Task = NonNullable<Step['task']>
const dateInputs = {
  start: 'datetime', end: 'datetime', deadline: 'datetime', duration: 'integer', allDay: 'boolean',
  reminderMinutes: 'integer', reminderOffsets: 'text[]',
}

// Insertion uses the selection that survived moving focus to the menu.
// Formula delimiters belong only to surrounding text. Typed operands are
// bound as a complete value and never pass through a string substitution.
function InlineInput({ dark, label, value, change, items, multiline, typed }: {
  dark: boolean; label: string; value: string; change: (text: string) => void; items: ExpressionItem[]
  multiline?: boolean; typed?: boolean
}) {
  const element = useRef<HTMLDivElement>(null)
  const { action } = useWorkflowLabels(dark)
  const { t } = useInputLabels()
  function insert(item: ExpressionLeaf) {
    const control = element.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')
    if (!control) return
    const start = control.selectionStart ?? value.length
    const end = control.selectionEnd ?? start
    const edit = expressionInsertion(value, start, end, item)
    const wrap = !typed && item.kind === 'function' && value.lastIndexOf('{{', start) <= value.lastIndexOf('}}', start)
    const token = wrap ? '{{' + edit.text + '}}' : edit.text
    change(value.slice(0, edit.start) + token + value.slice(edit.end))
    const caret = edit.caret + (wrap ? 2 : 0)
    requestAnimationFrame(() => {
      control.focus()
      control.setSelectionRange(caret, caret)
    })
  }
  return <div className="flex min-w-0 items-end gap-1">
    <div className="min-w-0 flex-1" ref={element}><Entry {...{ dark, label, value, change, multiline }} /></div>
    <ExpressionMenu appearance={action} label={t('insertField') + ' · ' + label} items={items} onPick={insert} />
  </div>
}

export function WorkflowTaskTemplate(props: Props) {
  const [open, show] = useState(false)
  const { w, action } = useWorkflowLabels(props.dark)
  return <>
    <ButtonControl appearance={action} label={w('taskTemplate')} onClick={() => show(true)} />
    {open && <TemplateForm {...props} close={() => show(false)} />}
  </>
}

function TemplateForm({ dark, csrfToken, node, change, close, kinds, targets }: Props & { close: () => void }) {
  const { action, primary, w, t, i18n, problem } = useWorkflowLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const { t: input } = useInputLabels(locale)
  const source = useContext(BindingSources)
  const { timeZone } = useContext(PreferencesContext)
  const subject = useSubject()
  const model = useObjectFields('Task')
  const schema = model.data
  const catalog = useExpressionCatalog(true, 'go')
  const tags = useTagCatalog(!!schema?.fields.tags?.create)
  const [task, update] = useState<Task>(node.task ?? {})
  const [assignee, assign] = useState(node.assignee)
  const move = node.kind === 'command'
  const chooseRecipient = node.delivery !== 'inline' && (!move || !!assignee)
  const rich = useRef<(text: string) => void>(null)
  const fields = task.fields ?? {}
  const edit = (patch: Partial<Task>) => update(previous => ({ ...previous, ...patch }))
  function patch(bindings: Record<string, Binding | undefined>) {
    const next = { ...fields }
    for (const [key, binding] of Object.entries(bindings)) {
      if (binding) next[key] = binding
      else delete next[key]
    }
    edit({ fields: Object.keys(next).length || task.template ? next : undefined })
  }
  const values: RecordValues = {}
  for (const [key, binding] of Object.entries(fields)) {
    if ('literal' in binding) values[key] = binding.literal
    if ('json' in binding) {
      try { values[key] = z.json().parse(JSON.parse(binding.json)) } catch { /* Retain an unfinished draft. */ }
    }
  }
  const title = (key: string) => schema?.fields[key] ? label(key, schema.fields[key]) : w('unavailableField')
  const references = (keys: string[]) => referenceMenu(keys, source.labels, w)
  const scalar = references(source.keys.filter(key => kinds.get(key) !== 'json' && !kinds.get(key)?.endsWith('[]')))
  const items = [...scalar, catalog.formulas(input('formula'))]
  const text = (key: 'title' | 'description' | 'approve' | 'reject', caption: string) =>
    <InlineInput dark={dark} label={w(caption)} items={items} value={task[key] ?? ''} multiline={key === 'description'}
      change={value => {
        // Even a text-only template needs fields to opt into single braces.
        const template = value.includes('{') || task.template
        edit({ [key]: value, template, fields: template ? fields : task.fields })
      }} />
  function typed(key: string, name: string, kind: string, literal?: ReactNode, target?: string) {
    const value = key === 'assignee' ? assignee : fields[key]
    const set = (next?: Binding) => key === 'assignee' ? assign(next) : patch({ [key]: next })
    const keys = source.keys.filter(ref => kinds.get(ref) === kind &&
      (!target || !targets.get(ref)?.target || targets.get(ref)?.target === target))
    const matches = references(keys)
    const formulas = catalog.formulas(input('formula'), kind)
    if (value && 'expression' in value) return <InlineInput key={key} dark={dark} typed label={name} value={value.expression}
      change={expression => set(expression ? { expression } : undefined)} items={items} />
    const reference = value && 'ref' in value
    return <div className="flex min-w-0 items-end gap-1" key={key}>
      <div className="min-w-0 flex-1">
        {reference ? <BindingSources value={{ keys, kinds, labels: source.labels }}>
          <BindingField dark={dark} label={name} value={value} kind={kind} allowFx={false}
            change={next => set('ref' in next ? next : undefined)} />
        </BindingSources> : target ?
          <CrmField standalone dark={dark} widthUnits="full" label={name} fieldType="relation">
            {control => <WorkflowTargets dark={dark} csrfToken={csrfToken} object={target} multiple={false}
              control={control} disabled={false} value={value && 'literal' in value ? value.literal : undefined}
              change={ids => set(ids[0] ? { literal: ids[0] } : undefined)} />}
          </CrmField> : literal ?? <span className="text-sm text-muted">{name}</span>}
      </div>
      {!reference && <ExpressionMenu label={input('insertField') + ' · ' + name} appearance={action}
        items={formulas.kind === 'group' && formulas.items.length ? [...matches, formulas] : matches}
        onPick={item => set(item.kind === 'field'
          ? { ref: item.key } : { expression: expressionInsertion('', 0, 0, item).text })} />}
    </div>
  }
  const schedule = schema && cardSchedule({ schema, row: { object: 'Task', id: '', values }, draft: true, grants: [] }, timeZone)
  const priority = schema?.fields.priority
  const document = values.description
  return <Modal open title={w('taskTemplate')} onClose={close}>
    <FieldSet locale={locale} usage="admin">
      <div className="@container grid max-h-[85dvh] w-2xl max-w-full grid-cols-1 gap-3 overflow-y-auto p-3">
        <div className="text-lg font-semibold">{w('taskTemplate')}</div>
        {text('title', 'taskTitle')}
        {model.isError && <Alert dark={dark} tone="error" title={problem(model.error)} />}
        <div className="grid min-w-0 gap-2 @lg:grid-cols-2">
          {move && node.delivery !== 'inline' && <Choice dark={dark} label={w('moveConflict')}
            items={['moveDefault', 'moveSelected']} display={w} value={assignee ? 'moveSelected' : 'moveDefault'}
            change={mode => assign(mode === 'moveSelected' ? { literal: '' } : undefined)} />}
          {chooseRecipient && typed('assignee', w(move ? 'moveResponsible' : 'assignee'), 'uuid', undefined, 'User')}
          {schema?.fields.list?.create && typed('listId', w('taskList'), 'uuid', undefined, 'TaskList')}
          {schema?.fields.taskType?.create && typed('taskTypeId', title('taskType'), 'uuid', undefined, 'TaskType')}
          {priority?.create && typed('priority', title('priority'), 'text',
            <CardPriority dark={dark} locale={locale} options={options(priority)} disabled={false}
              value={typeof values.priority === 'string' ? values.priority : null}
              onChange={(literal: string) => patch({ priority: { literal } })} />)}
        </div>
        {chooseRecipient && subject && (!assignee || 'literal' in assignee) &&
          <ButtonControl appearance={action} className="justify-self-start" label={w('assignSelf')} onClick={() => assign({ literal: subject })} />}
        {schedule && <div className="flex flex-wrap items-center gap-1">
          <CardSchedule dark={dark} locale={locale} value={schedule.value} available={{ ...schedule.available, recurrence: undefined, milestone: false }}
            onChange={next => patch(Object.fromEntries(Object.entries(schedule.changes(next)).map(([key, value]) =>
              [key, value == null ? undefined : typeof value === 'string' ? { literal: value } : { json: JSON.stringify(value) }]))) } />
          {Object.entries(dateInputs).map(([key, kind]) => schema?.fields[key]?.create && typed(key, title(key), kind))}
        </div>}
        {schema?.fields.tags?.create && typed('tags', title('tags'), 'text[]',
          <CardTags dark={dark} locale={locale} readOnly={!tags.data}
            value={Array.isArray(values.tags) ? values.tags.map(String) : []}
            options={tags.data?.items.map(item => ({ ...item, id: item.key, name: item.label })) ?? []}
            onChange={next => patch({ tags: { json: JSON.stringify(next) } })} />)}
        {schema?.fields.description?.create && <div className="flex min-w-0 items-start">
          <CrmField dark={dark} widthUnits="full" label={title('description')} fieldType="rich_text">
            {control => <Suspense fallback={<span>{t('loading')}</span>}>
              <RichTextControl {...control} t={input} insertTextRef={rich}
                value={editableDocument(document) ? document : { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph' }] } }}
                onValueChange={value => {
                  patch({ description: { json: JSON.stringify(value) } })
                  if (!task.template) update(before => ({ ...before, template: true }))
                }} />
            </Suspense>}
          </CrmField>
          <ExpressionMenu label={input('insertField') + ' · ' + title('description')} items={items} appearance={action}
            onPick={item => {
              const token = expressionInsertion('', 0, 0, item).text
              rich.current?.(item.kind === 'function' ? '{{' + token + '}}' : token)
            }} />
        </div>}
        <section className="grid grid-cols-1 gap-2 rounded-lg border border-divider bg-elevated/40 p-2">
          {text('description', 'actionText')}
          {node.kind === 'approval' && <div className="grid min-w-0 gap-2 @lg:grid-cols-2">
            <div><Toggle dark={dark} label={w('approveAllowed')} value={task.decision !== 'reject'}
              change={enabled => edit({ decision: enabled ? undefined : 'reject' })} />
              {task.decision !== 'reject' && text('approve', 'approveLabel')}</div>
            <div><Toggle dark={dark} label={w('rejectAllowed')} value={task.decision !== 'approve'}
              change={enabled => edit({ decision: enabled ? undefined : 'approve' })} />
              {task.decision !== 'approve' && text('reject', 'rejectLabel')}</div>
          </div>}
        </section>
        <footer className="flex justify-end gap-2">
          <ButtonControl appearance={action} label={t('cancel')} onClick={close} />
          <ButtonControl appearance={primary} label={t('apply')} onClick={() => { change({ task, assignee }); close() }} />
        </footer>
      </div>
    </FieldSet>
  </Modal>
}
