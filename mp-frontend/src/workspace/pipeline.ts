export { paint } from '../ui/catalog-colors'
import { z } from 'zod'
import { trackWrite } from '../record-writes'
import type { Schema } from './schema'
import { RecordRequestError, recordRow, request, type RecordProjection, type RecordRow, type RecordValues } from '../records'
import { componentI18n } from '../i18n'

export function defaultPipelineLabel(locale: string) {
  return componentI18n(locale, 'pipelines')._('primary')
}

export const transition = z.object({
  kind: z.enum(['move', 'cancel', 'complete', 'reopen']), to: z.string(), from: z.string(), required: z.string().array().optional(),
})
export const pipeline = z.object({
  version: z.int(), pipeline: z.string().optional(), modelRevision: z.string(), field: z.string(), stage: z.string(),
  kind: z.enum(['start', 'normal', 'success', 'failure']), transitions: transition.array(),
  history: z.array(z.object({
    stage: z.string(), enteredAt: z.string(), exitedAt: z.string().optional(), durationSeconds: z.int().nonnegative(),
  })), nextBefore: z.int().optional(),
})
export type Edge = z.infer<typeof transition>

// The preview evaluates the whole proposed record. The stage description
// is an upper bound and cannot tell which inputs effects already filled.
export function missingFields(reason: unknown, object: string, id: string) {
  if (!(reason instanceof RecordRequestError) || ![400, 422].includes(reason.status)) return []
  const fields = new Set<string>()
  for (const issue of reason.issues) {
    if (issue.object && issue.object !== object || issue.id && issue.id !== id) continue
    if (issue.code === 'required' && issue.field) fields.add(issue.field)
    if (object === 'Task' && issue.code === 'task_outcome') fields.add('outcome')
  }
  return [...fields]
}

// Required alone does not override the source record's dynamic rules.
// Only the writer can confirm that an input is available at the destination.
export function targetInputs(reason: unknown, object: string, id: string) {
  if (!(reason instanceof RecordRequestError) || ![400, 422].includes(reason.status)) return []
  return reason.issues.flatMap(issue => issue.object === object && issue.id === id && issue.code === 'required' &&
    issue.field && issue.params?.canSupply === true ? [issue.field] : [])
}

export function targetRow<T extends Pick<RecordProjection, 'ruleStates'>>(row: T, inputs?: string[]): T {
  if (!inputs?.length) return row
  const ruleStates = { ...row.ruleStates }
  for (const key of inputs) ruleStates[key] = { ...ruleStates[key], visible: true, editable: true }
  return { ...row, ruleStates }
}

export function canSupplyFields(schema: Schema, row: RecordProjection, required: string[]) {
  return required.every(key => Object.hasOwn(schema.fields, key) && schema.fields[key].update &&
    row.ruleStates?.[key]?.visible !== false && row.ruleStates?.[key]?.editable !== false)
}

type TransitionRequest = {
  modelRevision: string; version: number; to: string; values: RecordValues
}

export async function previewTransition(path: string, csrfToken: string, body: TransitionRequest, signal?: AbortSignal) {
  const command = { method: 'POST', csrfToken, body } as const
  const row = recordRow.parse(await request(path + '/transition-preview', command, signal))
  return { command, row }
}

export async function transitionRecord(target: { object: string; id: string; field: string },
  csrfToken: string, body: TransitionRequest, idempotencyKey: string, onValidated?: (row: RecordRow) => void, signal?: AbortSignal) {
  const path = 'records/' + target.object + '/' + target.id
  const { command, row } = await previewTransition(path, csrfToken, body, signal)
  if (row.id !== target.id) throw new RecordRequestError(409)
  onValidated?.(row)
  return trackWrite({ ...target, version: body.version }, [target.field, ...Object.keys(body.values)], async () =>
    recordRow.parse(await request(path + '/transition', { ...command, idempotencyKey }, signal)))
}
