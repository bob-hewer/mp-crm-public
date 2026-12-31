import { z } from 'zod'
import { messageRef, targetRef as target } from './message-ref-schema'

const key = z.string().min(1)

const reason = z.object({
  code: key, target, label: key.optional(), attribute: key.optional(), row: z.int().positive().optional(), severity: key.optional(),
  message: messageRef.optional().catch(undefined), causedBy: z.array(z.object({ target, action: key.optional() })).optional(),
}).transform(({ message, ...reason }) => ({ ...reason, message: message ?? { key: reason.code } }))

export const diagnosticEvent = z.object({
  eventId: z.guid(), action: key.optional(), code: key, reasons: reason.optional().catch(undefined).array(),
  truncated: z.boolean().optional(), additional: z.int().nonnegative().optional(),
}).transform(event => {
  const reasons = event.reasons.filter(item => item !== undefined)
  const omitted = event.reasons.length - reasons.length
  if (!omitted) return { ...event, reasons }
  // A server-side truncation can have an unknown count, even when local omissions are known.
  const additional = event.truncated && event.additional === undefined ? undefined : (event.additional ?? 0) + omitted
  return { ...event, reasons, truncated: true, additional }
})
export type DiagnosticEvent = z.infer<typeof diagnosticEvent>

// Bind each request to its session at dispatch. A late reply must never reach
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

// Histories supply the latest reports first. Save a page in one storage write.
export function reportDiagnostic(token: string, event: DiagnosticEvent | (DiagnosticEvent | undefined)[]) {
  const events = Array.isArray(event) ? event.filter(item => item !== undefined) : [event]
  if (events.length) listeners.get(token)?.forEach(listener => listener(events))
}
