import { z } from 'zod'
import { fitsMessageSize, messageLimits, type MessageArg, type MessageRef, type TargetRef } from './message-ref'

const text = z.string().refine(fitsMessageSize)
const key = text.min(1)
export const targetRef = z.object({
  scope: key, objectKey: key.optional(), id: key.optional(), path: text.array().max(messageLimits.entries),
}) satisfies z.ZodType<TargetRef>
// A JSON Pointer can include empty segments. Caption lookup requires actual keys.
const labelTarget = targetRef.refine(target => target.path.every(Boolean))

function reference(depth: number): z.ZodType<MessageRef> {
  const atom = z.union([
    text, z.number(), z.boolean(), z.null(), z.object({ kind: z.literal('label'), target: labelTarget }),
    depth < messageLimits.depth ? z.intersection(z.object({ kind: z.literal('message') }), reference(depth + 1)) : z.never(),
  ])
  const argument: z.ZodType<MessageArg> = z.union([atom, atom.array().max(messageLimits.entries)])
  const params = z.record(key, argument).refine(values => Object.keys(values).length <= messageLimits.entries)
  return z.object({ key, params: params.optional() })
}

// Catalog links and separators are only known once the reader's locale is selected.
export const messageRef = reference(1)
