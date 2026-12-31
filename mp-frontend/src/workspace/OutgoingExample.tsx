import { useMutation } from '@tanstack/react-query'
import { useContext, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import type { RelationRecord } from '../ui/RelationControl'
import { useIntegrationLabels } from './Memberships'
import { RecordPicker } from './RecordPicker'
import { quiet, type Screen } from './runtime'
import { useWorkflowLabels } from './WorkflowFields'
import { PreferencesContext } from './preferences'
import { useInputLabels } from './input-labels'
import { readWorkflowValue, WorkflowInput, type WorkflowValue } from './WorkflowInput'
import { parameterTitle, workflowFeedback, workflowIssueLabel } from './workflow-labels'
import { outgoingSettings } from './workflow-model'

const example = z.strictObject({
  version: z.int().positive().optional(), preparedAt: z.iso.datetime({ offset: true }), method: z.string(),
  headers: z.record(z.string(), z.string()).optional(), body: z.string().optional(), contentType: z.string().optional(),
  items: z.strictObject({
    destination: z.enum(['primary', 'additional']), url: z.string().optional(),
    status: z.int().optional(), failed: z.boolean().optional(), response: z.string().optional(),
  }).array().min(1).max(2),
})
type Settings = z.infer<typeof outgoingSettings>
type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  path: string; rule: Settings; id?: string; revision?: number; valid: boolean; checking: (pending: boolean) => void
}
const codeStyle = 'max-h-48 min-w-0 overflow-auto whitespace-pre-wrap wrap-anywhere rounded bg-surface px-2 py-1 text-sm'

export function OutgoingExample({ dark, csrfToken, path, rule, id, revision, valid, checking }: Props) {
  const { text, action, problem } = useIntegrationLabels(dark)
  const { w } = useWorkflowLabels(dark)
  const [record, pick] = useState<RelationRecord | null>(null)
  const needsRecord = rule.scope === 'record'
  const [draft, setDraft] = useState<Record<string, WorkflowValue>>({})
  const { timeZone } = useContext(PreferencesContext)
  const { feedback } = useInputLabels()
  const values: Record<string, unknown> = {}
  const fields = Object.entries(rule.parameters ?? {}).map(([name, field]) => {
    const value = Object.hasOwn(draft, name) ? draft[name] : ''
    const parsed = value ? readWorkflowValue(field, value, timeZone, feedback, w) : undefined
    if (parsed && !parsed.issue) values[name] = parsed.value
    return { name, field, value, issue: parsed?.issue, missing: !value && field.required }
  })
  const check = useMutation({
    ...quiet,
    onMutate: () => checking(true),
    onSettled: () => checking(false),
    mutationFn: async ({ settings, preview }: { settings: Settings; preview?: z.infer<typeof example> }) => {
      const body = z.encode(outgoingSettings, { ...settings, label: settings.label.trim() })
      return example.parse(await request(path + (preview ? '/test' : '/preview'), {
        method: 'POST', csrfToken, body: { ...body, id, revision, values: fields.length ? values : undefined, recordId: record?.id,
          version: preview?.version, preparedAt: preview?.preparedAt },
      }))
    },
  })
  // The editor replaces the settings object on each edit. Only the exact
  // reviewed draft and record may enable a real request.
  const current = check.variables?.settings === rule
  const result = current ? check.data : undefined
  const error = current ? check.error : undefined
  const rejected = workflowFeedback(error, rule.parameters ?? {}, feedback, w)
  const input = error instanceof RecordRequestError && error.workflowIssue?.input
  const disabled = !valid || fields.some(item => item.missing || item.issue) || needsRecord && !record || check.isPending
  return <section className="grid min-w-0 grid-cols-1 gap-2">
    <h3 className="font-semibold">{text('testRule')}</h3>
    {fields.map(({ name, field, value, issue, missing }) =>
      <WorkflowInput key={name} dark={dark} csrfToken={csrfToken} field={field} value={value} required={field.required}
        label={parameterTitle(name, field, w)} rejected={{ error, name }} disabled={check.isPending} issue={issue ?? rejected[name] ?? (missing ? feedback('required') : undefined)}
        change={next => { check.reset(); setDraft({ ...draft, [name]: next }) }} />)}
    {needsRecord && <RecordPicker dark={dark} csrfToken={csrfToken} object={rule.object}
      label={text('sampleRecord')} value={record} change={next => { check.reset(); pick(next) }} />}
    {rule.http.bodyMode === 'changes' && <p className="text-sm text-muted">{text('sampleChange')}</p>}
    <div className="flex flex-wrap gap-2">
      <ButtonControl appearance={action} label={text('previewRequest')} disabled={disabled}
        loading={check.isPending && !check.variables.preview ? 'left' : undefined} onClick={() => check.mutate({ settings: rule })} />
      <ButtonControl appearance={action} label={text('sendTest')} disabled={disabled || !result}
        loading={check.isPending && check.variables.preview ? 'left' : undefined} onClick={() => { if (result) check.mutate({ settings: rule, preview: result }) }} />
    </div>
    <p className="text-sm text-muted">{text('testHint')}</p>
    {error && <Alert inline dark={dark} tone="error" title={input ? workflowIssueLabel(input, w)
      : error instanceof RecordRequestError && error.status === 400 ? text('invalid') : problem(error)} />}
    {result && <div aria-live="polite" className="grid min-w-0 grid-cols-1 gap-2">
      <div className="grid min-w-0 grid-cols-1 gap-2 @min-[600px]/inspector:grid-cols-2">
        {result.items.map(item => {
          const origin = item.destination === 'primary' ? rule.http.origin : rule.additional?.origin
          return <section key={item.destination} aria-label={text(item.destination)} className="grid min-w-0 content-start gap-1">
            <h4 className="text-sm font-semibold">{text(item.destination)}</h4>
            <code className="wrap-anywhere text-sm">{result.method} {item.url ?? origin + '/…'}</code>
            {item.failed && <Alert inline dark={dark} tone="error" title={text('testFailed')} />}
            {item.status && <>
              <p className={item.status >= 200 && item.status < 300 ? 'font-semibold' : 'font-semibold text-danger'}>
                HTTP {item.status}{item.status === 429 && ' · ' + text('quotaResponse')}
              </p>
              {(!item.url || rule.keepHeaders || rule.keepBody) && <p className="text-sm text-muted">{text('hiddenResponse')}</p>}
              {item.response && <pre className={codeStyle}>{item.response}</pre>}
            </>}
          </section>
        })}
      </div>
      {result.contentType && <code className="text-sm">Content-Type: {result.contentType}</code>}
      {rule.keepHeaders && <p className="text-sm text-muted">{w('httpHeaderName')} · {text('hiddenValue')}</p>}
      {result.headers && <pre className={codeStyle}>{Object.entries(result.headers).map(([name, value]) => name + ': ' + value).join('\n')}</pre>}
      {result.body ? <pre className={codeStyle}>{result.body}</pre> : <p className="text-sm text-muted">
        {rule.keepBody ? w('httpBodyMode') + ' · ' + text('hiddenValue') : w('httpNoBody')}</p>}
    </div>}
  </section>
}
