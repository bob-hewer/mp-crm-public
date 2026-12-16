import { colorAccent } from '../ui/catalog-colors'
import { z } from 'zod'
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

export async function transitionRecord(path: string, csrfToken: string, body: TransitionRequest, idempotencyKey: string) {
  const command = await previewTransition(path, csrfToken, body)
  return recordRow.parse(await request(path + '/transition', { ...command, idempotencyKey }))
}

// Repeated visits stay in the log. On the strip a previous stage can itself
// be an allowed return destination. Show that arrow in its last position once.
export function arrows(current: string, history: { stage: string }[], transitions: Pick<Edge, 'to' | 'kind'>[]) {
  const visited = [...new Set([current, ...history.map(item => item.stage)])].reverse()
  return [...visited, ...transitions.filter(edge => edge.kind === 'move' && !visited.includes(edge.to)).map(edge => edge.to)]
}

export function elapsed(seconds: number) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => value.toString().padStart(2, '0')).join(':')
}

// Theme roles follow the current palette. For explicit sRGB colors compute the readable foreground.
export function paint(value: string | undefined) {
  const accent = colorAccent(value)
  if (!value || !accent) return
  if (!value.startsWith('#')) return { backgroundColor: accent, color: 'var(--color-content)' }
  const [r, g, b] = [1, 3, 5].map(i => {
    const s = Number.parseInt(value.slice(i, i + 2), 16) / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return { backgroundColor: value, color: r * .2126 + g * .7152 + b * .0722 > .179 ? '#000' : '#fff' }
}
