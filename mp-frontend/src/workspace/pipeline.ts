export { paint } from '../ui/catalog-colors'
import { z } from 'zod'
import { trackWrite } from '../record-writes'
import { recordRow, request, type RecordValues } from '../records'
import en from '../../resources/i18n/en/pipelines.json'
import ru from '../../resources/i18n/ru/pipelines.json'

export function defaultPipelineLabel(locale: string) {
  return locale === 'ru' ? ru.primary : en.primary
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

type TransitionRequest = {
  modelRevision: string; version: number; to: string; values: RecordValues
}

export async function previewTransition(path: string, csrfToken: string, body: TransitionRequest) {
  const command = { method: 'POST', csrfToken, body } as const
  recordRow.parse(await request(path + '/transition-preview', command))
  return command
}

export async function transitionRecord(target: { object: string; id: string; field: string },
  csrfToken: string, body: TransitionRequest, idempotencyKey: string) {
  const path = 'records/' + target.object + '/' + target.id
  const command = await previewTransition(path, csrfToken, body)
  return trackWrite({ ...target, version: body.version }, [target.field, ...Object.keys(body.values)], async () =>
    recordRow.parse(await request(path + '/transition', { ...command, idempotencyKey })))
}
