import { useMutation, useQuery } from '@tanstack/react-query'
import { IconChecklist, IconPlayerPlay, IconRoute } from '@tabler/icons-react'
import { format, parseISO } from 'date-fns'
import { useRef, useState } from 'react'
import { z } from 'zod'
import { request, RecordRequestError } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { CalendarControl } from '../ui/CalendarControl'
import { temporalIssue } from '../ui/calendar-values'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { checkInput } from '../ui/feedback/validation'
import { Modal } from '../ui/Modal'
import { TextareaControl } from '../ui/ValueControls'
import { useInputLabels } from './input-labels'
import { quiet, type Screen, useLabels } from './runtime'

const name = z.string().regex(/^[a-z][A-Za-z0-9]{0,62}$/)
const parameters = z.record(name, z.object({ kind: z.string(), required: z.boolean().optional() }))
const receipt = z.object({ version: z.int().positive() })
const actionSchema = receipt.extend({
  key: name, object: z.string(), label: z.string(), scope: z.enum(['object', 'record', 'selection']),
  parameters: parameters.optional(), placements: z.string().array().optional(),
})
const runSchema = z.object({
  id: z.guid(), object: z.string(), recordId: z.guid().optional(), node: z.string(), process: name,
  status: z.enum(['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled']),
  form: parameters.optional(),
})
type Task = z.infer<typeof runSchema>
type Selection = { title: string } & ({ task: Task } | { action: z.infer<typeof actionSchema> })
type Props = Screen & { id: string }

export function Actions(props: Props) {
  const { dark, schema, id } = props
  const { t, action, i18n } = useLabels(dark)
  const [picked, pick] = useState<Selection>()
  const title = i18n._('flow.title')
  const actions = useQuery({
    ...quiet, enabled: false, queryKey: ['crm', 'actions', schema.object, schema.revision],
    queryFn: async ({ signal }) => z.object({ items: actionSchema.array() })
      .parse(await request('actions', { method: 'GET' }, signal)).items,
  })
  const inbox = useQuery({
    ...quiet, enabled: false, queryKey: ['crm', 'inbox', schema.object, id],
    queryFn: async ({ signal }) => z.object({ items: runSchema.array() })
      .parse(await request('workflow-inbox', { method: 'GET' }, signal)).items,
  })
  function refresh() {
    void actions.refetch({ cancelRefetch: false })
    void inbox.refetch({ cancelRefetch: false })
  }
  const commands: Command[] = []
  if (!inbox.isFetching && !inbox.error) {
    for (const task of inbox.data ?? []) {
      if (task.object !== schema.object || task.recordId !== id || task.status !== 'waiting') continue
      const title = [i18n._('flow.task'), task.process, task.node].join(' · ')
      commands.push({ id: task.id, label: title, icon: <IconChecklist />, onClick: () => pick({ title, task }) })
    }
  }
  if (!actions.isFetching && !actions.error) {
    for (const item of actions.data ?? []) {
      if (item.object !== schema.object || !item.placements?.includes('button')) continue
      const title = item.label || item.key
      commands.push({ id: item.key, label: title, icon: <IconPlayerPlay />, onClick: () => pick({ title, action: item }) })
    }
  }
  if (actions.error || inbox.error)
    commands.push({ id: 'retry-load', label: t('retry'), onClick: refresh })
  if (!commands.length)
    commands.push({ id: 'empty-menu', label: actions.isFetching || inbox.isFetching ? t('loading') : i18n._('flow.none'),
      disabled: true, onClick: () => {} })
  return <>
    <ActionMenu label={title} items={commands} appearance={action}
      trigger={<ButtonControl iconOnly label={title} leading={<IconRoute />} appearance={action} onClick={refresh}
        onKeyDown={event => { if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) refresh() }} />} />
    {picked && <WorkflowDialog {...props} picked={picked} close={() => pick(undefined)} />}
  </>
}

function parseValue(kind: string, value: string): unknown {
  if (kind === 'boolean') return value === 'true'
  if (kind === 'integer' || kind === 'decimal') {
    const checked = checkInput({ type: kind }, value)
    return checked.status === 'ok' ? checked.value : undefined
  }
  if (kind === 'date' || kind === 'datetime') {
    if (temporalIssue(kind, value)) return
    if (kind === 'date') return value
    const instant = parseISO(value)
    return format(instant, 'yyyy-MM-dd HH:mm') === value ? instant.toISOString() : undefined
  }
  if (kind === 'uuid') return z.guid().safeParse(value).data
  if (kind === 'text') return value
  if (kind === 'json' || kind.endsWith('[]')) {
    try {
      const parsed: unknown = JSON.parse(value)
      if (kind.endsWith('[]') && (!Array.isArray(parsed) || parsed.length > 200 || parsed.includes(null))) return
      return parsed
    } catch {
      return
    }
  }
}

function WorkflowDialog({ dark, csrfToken, id, picked, close }: Props & { picked: Selection; close: () => void }) {
  const { t, i18n, input, primary, problem } = useLabels(dark)
  const { locale, t: calendar } = useInputLabels()
  const text = (key: string) => i18n._('flow.' + key)
  const task = 'task' in picked ? picked.task : undefined
  const action = 'action' in picked ? picked.action : undefined
  const fields = Object.entries(task?.form ?? action?.parameters ?? {})
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [issues, setIssues] = useState<Record<string, string>>({})
  const [validated, setValidated] = useState<{ body: object; version: number }>()
  const [started, setStarted] = useState<string>()
  const [answered, setAnswered] = useState(false)
  const key = useRef<string | undefined>(undefined)
  const status = useQuery({
    ...quiet, enabled: false, queryKey: ['crm', 'process', started],
    queryFn: async ({ signal }) => runSchema.parse(await request('workflow-runs/' + started, { method: 'GET' }, signal)),
  })
  const submit = useMutation({
    ...quiet,
    mutationFn: async () => {
      if (validated && action) {
        key.current ??= crypto.randomUUID()
        const result = await request('actions/' + action.key + '/run', {
          method: 'POST', csrfToken, body: validated.body, idempotencyKey: key.current,
        })
        setStarted(receipt.extend({ id: z.guid() }).parse(result).id)
        return
      }
      const issues: Record<string, string> = {}
      const values: Record<string, unknown> = {}
      for (const [name, field] of fields) {
        const value = draft[name]
        if (!value) {
          if (field.required) issues[name] = i18n._('auth.required')
          continue
        }
        const parsed = parseValue(field.kind, value)
        if (parsed == null) issues[name] = text('invalid')
        else values[name] = parsed
      }
      setIssues(issues)
      if (Object.keys(issues).length) return
      if (task) {
        await request('workflow-runs/' + task.id + '/answer', {
          method: 'POST', csrfToken, body: { node: task.node, values },
        })
        setAnswered(true)
      } else if (action) {
        const body = {
          ...(action.scope === 'record' ? { id } : action.scope === 'selection' ? { ids: [id] } : {}),
          ...(Object.keys(values).length ? { values } : {}),
        }
        const result = await request('actions/' + action.key + '/preview', { method: 'POST', csrfToken, body })
        const { version } = receipt.parse(result)
        if (version !== action.version) throw new RecordRequestError(409)
        setValidated({ body, version })
      }
    },
  })
  const control = useMutation({
    ...quiet,
    mutationFn: async (operation: 'cancel' | 'retry') => {
      await request('workflow-runs/' + started + '/' + operation, { method: 'POST', csrfToken })
      await status.refetch()
    },
  })
  const pending = submit.isPending || control.isPending
  const error = submit.error ?? control.error ?? status.error
  const main = { ...primary, size: 'md' } as const
  const state = status.data?.status
  return <Modal open onClose={() => { if (!pending) close() }} title={picked.title}>
    <FieldSet usage="admin">
      <div className="grid w-96 max-w-full grid-cols-1 gap-4 p-4">
        <h2 className="font-semibold">{picked.title}</h2>
        {answered ? <Alert tone="success" dark={dark} title={text('answered')} /> :
          started ? <>
            <Alert tone="success" dark={dark} title={text('started')} description={started} />
            {state && <p role="status">{text(state)} · {status.data?.node}</p>}
            <ButtonControl label={text('status')} appearance={input} disabled={pending || status.isFetching}
              onClick={() => void status.refetch()} />
            {state === 'failed' && <ButtonControl label={text('retry')} appearance={main} disabled={pending}
              onClick={() => control.mutate('retry')} />}
            {state && !['completed', 'cancelled'].includes(state) &&
              <ButtonControl label={text('cancel')} appearance={input} disabled={pending} onClick={() => control.mutate('cancel')} />}
          </> : <>
            {fields.map(([name, { kind, required }]) => {
              const value = draft[name] ?? ''
              const json = kind === 'json' || kind.endsWith('[]')
              const label = name === 'approved' && kind === 'boolean' ? text('approve') : name
              function update(value: string) {
                setDraft(previous => ({ ...previous, [name]: value }))
                setIssues(previous => ({ ...previous, [name]: '' }))
                setValidated(undefined)
                key.current = undefined
                submit.reset()
              }
              return <CrmField key={name} widthUnits="full" standalone dark={dark} fieldType={kind} label={label}
                required={required} issue={issues[name]} disabled={pending}
                description={json ? text(kind === 'json' ? 'json' : 'array') : undefined}>
                {control => {
                  const input = { ...control, value, onValueChange: update }
                  if (kind === 'boolean') return <SelectControl {...control} items={['true', 'false']}
                    itemLabels={{ true: text('yes'), false: text('no') }} value={value || null}
                    emptyLabel={t('empty')} placeholder={text('choose')} onValueChange={value => update(value ?? '')} />
                  if (kind === 'date' || kind === 'datetime') return <CalendarControl {...input} kind={kind} locale={locale} t={calendar} />
                  if (json) return <TextareaControl {...input} />
                  return <InputControl {...input} inputMode={kind === 'integer' ? 'numeric' : kind === 'decimal' ? 'decimal' : 'text'} />
                }}
              </CrmField>
            })}
            {validated && <Alert tone="info" dark={dark} title={i18n._('flow.ready', { version: validated.version })} />}
            <ButtonControl label={text(task ? 'answer' : validated ? 'start' : 'preview')} disabled={pending}
              appearance={main} onClick={() => submit.mutate()} />
          </>}
        {error && <Alert tone="error" dark={dark} title={error instanceof RecordRequestError && error.status === 409
          ? text('changed') : problem(error)} />}
        <ButtonControl label={t('close')} appearance={input} onClick={close} disabled={pending} />
      </div>
    </FieldSet>
  </Modal>
}
