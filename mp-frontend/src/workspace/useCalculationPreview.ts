import { hashKey } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { recordDraft, recordRow, request, type RecordRow, type RecordValues } from '../records'
import { cardRules } from './card-rules'
import type { Schema } from './schema'
import { detachedMembers } from './useMemberCreation'

const previewDelay = 200

const validation = recordDraft.pick({ preview: true, ruleStates: true }).extend({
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
  const creating = !!draft
  const rules = useMemo(() => cardRules(schema, creating), [schema, creating])
  const [local, preview] = useState<RecordValues>()
  const [input, stage] = useState<RecordValues>()
  // Only inputs to local rules need immediate decoding. Calculations
  // still share a single delayed request for the latest valid edit.
  const pending = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(pending.current), [])
  const previewValues = useCallback((read: () => RecordValues | undefined, field?: string) => {
    const immediate = !!field && rules.dependencies.has(field)
    const values = immediate ? read() : undefined
    preview(values)
    if (!outputs.length && (!field || !rules.serverInputs.has(field))) {
      return () => preview(current => current === values ? undefined : current)
    }
    clearTimeout(pending.current)
    stage(undefined)
    const timer = setTimeout(() => stage(immediate ? values : read()), previewDelay)
    pending.current = timer
    return () => {
      // The previous field can blur after the next one has staged input.
      if (pending.current !== timer) return
      clearTimeout(timer)
      pending.current = undefined
      preview(undefined)
      stage(undefined)
    }
  }, [outputs, rules])
  const values = draft ? edits : input
  // A rule preview validates the whole proposed graph. Only a change
  // to a server-marked input should invalidate or launch that request.
  const trigger = useMemo(() => {
    if (!values || outputs.length) return values
    const defaults = draft?.preview?.find(item => item.id === draft.id && item.object === schema.object)?.values
    const changed = Object.entries(values).filter(([key, value]) => {
      if (!rules.serverInputs.has(key)) return false
      const prior = draft && Object.hasOwn(draft.values, key) ? draft.values[key] : defaults?.[key]
      return !draft || hashKey([value]) !== hashKey([prior])
    })
    return changed.length ? hashKey([Object.fromEntries(changed)]) : undefined
  }, [values, outputs, draft, schema, rules])
  const attempt = useMemo(() => {
    const source = draft ?? record
    if (!enabled || !source || !trigger || !values || !Object.keys(values).length) return
    const path = 'records/' + schema.object + (draft ? '/drafts/' : '/') + source.id + '/validate'
    const removeRelated = draft && detachedMembers(schema, draft, values)
    const body = draft ? { revision: draft.revision, values, removeRelated: removeRelated?.length ? removeRelated : undefined }
      : { version: record?.version, values }
    return { path, id: source.id, body }
  }, [schema, draft, record, trigger, enabled])
  const [result, receive] = useState<{ attempt: NonNullable<typeof attempt>; values: RecordValues; ruleStates: RecordRow['ruleStates'] }>()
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
        receive({ attempt, values: root?.values ?? {}, ruleStates: response.ruleStates })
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
  function project<T extends Pick<RecordRow, 'values' | 'ruleStates'>>(row: T): T {
    const hints = result?.attempt === attempt ? result?.ruleStates : undefined
    const source = hints ? { ...row, ruleStates: { ...row.ruleStates, ...hints } } : row
    return rules.project(source, draft ? undefined : local)
  }
  return { previewValues: outputs.length || rules.dependencies.size || rules.serverInputs.size ? previewValues : undefined, display, project }
}
