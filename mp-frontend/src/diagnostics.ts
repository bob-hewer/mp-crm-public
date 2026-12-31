import { z } from 'zod'
import type { MessageArg, MessageRef, TargetRef } from './message-ref'

const key = z.string().min(1)
const target = z.object({
  scope: key, objectKey: key.optional(), id: key.optional(), path: z.string().array().max(32),
}) satisfies z.ZodType<TargetRef>

function reference(depth: number): z.ZodType<MessageRef> {
  const atom = z.union([
    z.string(), z.number(), z.boolean(), z.null(), z.object({ kind: z.literal('label'), target }),
    depth < 8 ? z.intersection(z.object({ kind: z.literal('message') }), reference(depth + 1)) : z.never(),
  ])
  const argument: z.ZodType<MessageArg> = z.union([atom, atom.array().max(32)])
  return z.object({ key, params: z.record(key, argument).optional() })
}

const reason = z.object({
  code: key, target, label: key.optional(), attribute: key.optional(), row: z.int().positive().optional(), severity: key.optional(),
  message: reference(1), causedBy: z.array(z.object({ target, action: key.optional() })).optional(),
})

export const diagnosticEvent = z.object({
  eventId: z.guid(), action: key.optional(), code: key, reasons: reason.array(),
  truncated: z.boolean().optional(), additional: z.int().nonnegative().optional(),
})
export type DiagnosticEvent = z.infer<typeof diagnosticEvent>

// Bind each write to its session at dispatch. A late reply must never reach
// the next user's notification history.
type Listener = (events: DiagnosticEvent[]) => void
const listeners = new Map<string, Set<Listener>>()

export function observeDiagnostics(token: string, listener: Listener) {
  const active = listeners.get(token) ?? new Set<Listener>()
  listeners.set(token, active)
  active.add(listener)
  return () => {
    active.delete(listener)
    if (!active.size) listeners.delete(token)
  }
}

export function reportDiagnostic(token: string, ...events: DiagnosticEvent[]) {
  if (events.length) listeners.get(token)?.forEach(listener => listener(events))
}
