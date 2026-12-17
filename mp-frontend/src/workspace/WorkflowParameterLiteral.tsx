import { useLingui } from '@lingui/react'
import { useContext, useState } from 'react'
import { z } from 'zod'
import type { FieldControl } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { localDateTime } from './field-display'
import { useInputLabels } from './input-labels'
import { PreferencesContext } from './preferences'
import { WorkflowInput, readWorkflowValue, type WorkflowValue } from './WorkflowInput'
import type { Binding, Parameters } from './workflow-model'

type Parameter = Parameters[string]

// A stored literal uses the wire type. The launch controls edit text, local
// dates and rows, including incomplete values while the author is typing.
function initialValue(field: Parameter, binding: Binding | undefined, timeZone: string): WorkflowValue {
  let saved: unknown
  if (binding && 'literal' in binding) saved = binding.literal
  if (binding && 'json' in binding) {
    try { saved = JSON.parse(binding.json) } catch { return binding.json }
  }
  function text(item: Parameter, value: unknown): string {
    if (value == null) return ''
    if (item.component === 'duration' && typeof value === 'number') {
      return [Math.floor(value / 86400), Math.floor(value / 3600) % 24, Math.floor(value / 60) % 60, value % 60]
        .map(part => String(part).padStart(2, '0')).join(':')
    }
    if (item.component === 'currency' && !z.object({ value: z.string(), currency: z.string() }).safeParse(value).success) return ''
    if (item.kind.replace(/\[\]$/, '') === 'datetime' && typeof value === 'string' &&
      z.iso.datetime({ offset: true }).safeParse(value).success) return localDateTime(value, timeZone)
    return item.kind.startsWith('json') ? JSON.stringify(value) : String(value)
  }
  if (!field.kind.endsWith('[]')) return text(field, saved)
  if (!Array.isArray(saved)) return ''
  const columns = Object.entries(field.columns ?? {})
  if (!columns.length || !saved.length) return saved.map(value => text(field, value))
  return { rows: saved.map(row => Object.fromEntries(columns.map(([key, cell]) => [key, text(cell, row?.[key])]))) }
}

export function WorkflowParameterLiteral({ dark, control, csrfToken, field, binding, change }: {
  dark: boolean; control: FieldControl; csrfToken: string; field: Parameter; binding?: Binding; change: (entry: Binding) => void
}) {
  const { timeZone } = useContext(PreferencesContext)
  const { feedback } = useInputLabels()
  const { i18n } = useLingui()
  const [draft, set] = useState<{ value: WorkflowValue; entry: Binding; issue?: string }>()
  const local = draft && draft.entry === binding ? draft : undefined
  function edit(value: WorkflowValue) {
    const result = value === '' ? { value: null, issue: undefined }
      : readWorkflowValue(field, value, timeZone, feedback, key => i18n._('workflows.' + key))
    const entry = typeof result.value === 'string' ? { literal: result.value } : { json: JSON.stringify(result.value) ?? '' }
    set({ value, entry, issue: result.issue })
    change(entry)
  }
  return <div className="grid min-w-0 flex-1 gap-1">
    <WorkflowInput dark={dark} label={control.label} csrfToken={csrfToken} field={field} disabled={!!control.disabled}
      literalControl={control} value={local?.value ?? initialValue(field, binding, timeZone)} change={edit} />
    {local?.issue && <Alert tone="error" title={local.issue} dark={dark} />}
  </div>
}
