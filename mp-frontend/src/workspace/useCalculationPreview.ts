import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { recordDraft, recordRow, request, type RecordRow, type RecordValues } from '../records'
import type { Schema } from './schema'
import { detachedMembers } from './useMemberCreation'

const previewDelay = 200

const validation = recordDraft.pick({ preview: true }).extend({
  schemaRevision: z.string(),
  version: recordRow.shape.version.optional(),
  revision: recordDraft.shape.revision.optional(),
})

type Props = {
  schema: Schema
  csrfToken: string
  draft?: z.infer<typeof recordDraft>
  edits: RecordValues
  record?: RecordRow
  enabled: boolean
}

export function useCalculationPreview({ schema, csrfToken, draft, edits, record, enabled }: Props) {
  const outputs = useMemo(() => Object.values(schema.fields).flatMap(field =>
    field.calculated ? field.attributes.map(attribute => attribute.key) : []), [schema.fields])
  const [input, stage] = useState<RecordValues>()
  // A saved editor owns its draft. Keep rapid edits out of card state and
  // serialize only the latest one after the preview delay. Clear the previous
  // result immediately so a superseded request cannot replace newer input.
  const pending = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(pending.current), [])
  const previewValues = useCallback((read: () => RecordValues | undefined) => {
    clearTimeout(pending.current)
    stage(undefined)
    const timer = setTimeout(() => stage(read()), previewDelay)
    pending.current = timer
    return () => {
      // The previous field can blur after the next one has staged input.
      if (pending.current !== timer) return
      clearTimeout(timer)
      pending.current = undefined
      stage(undefined)
    }
  }, [])
  const values = draft ? edits : input
  const attempt = useMemo(() => {
    const source = draft ?? record
    if (!enabled || !source || !outputs.length || !values || !Object.keys(values).length) return
    const path = 'records/' + schema.object + (draft ? '/drafts/' : '/') + source.id + '/validate'
    const removeRelated = draft && detachedMembers(schema, draft, values)
    const body = draft ? { revision: draft.revision, values, removeRelated: removeRelated?.length ? removeRelated : undefined }
      : { version: record?.version, values }
    return { path, id: source.id, body }
  }, [schema, draft, record, values, outputs, enabled])
  const [result, receive] = useState<{ attempt: NonNullable<typeof attempt>; values: RecordValues }>()
  useEffect(() => {
    if (!attempt) return
    const controller = new AbortController()
    const { signal } = controller
    const validate = async () => {
      try {
        const { path, body, id } = attempt
        const response = validation.parse(await request(path, { method: 'POST', body, csrfToken }, signal))
        if (signal.aborted || response.schemaRevision !== schema.revision ||
          response.version !== body.version || response.revision !== body.revision) return
        const root = response.preview?.find(item => item.id === id && item.object === schema.object)
        receive({ attempt, values: root?.values ?? {} })
      } catch {
        // A preview never authorizes or blocks a write. Submission owns errors.
      }
    }
    // Creation drafts already hold their edits in the form for submission.
    const timer = attempt.body.revision !== undefined ? setTimeout(validate, previewDelay) : undefined
    if (!timer) void validate()
    return () => { clearTimeout(timer); controller.abort() }
  }, [attempt, csrfToken, schema])

  function display(values: RecordValues) {
    // A superseded response cannot replace the next draft, even if its version
    // matches. Only calculated outputs may override the current projection.
    if (!result || result.attempt !== attempt) return values
    const next = { ...values }
    for (const key of outputs) {
      if (Object.hasOwn(result.values, key)) next[key] = result.values[key]
      else delete next[key]
    }
    return next
  }
  return { previewValues: outputs.length ? previewValues : undefined, display }
}
