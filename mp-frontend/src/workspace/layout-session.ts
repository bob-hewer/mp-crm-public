import { replaceEqualDeep, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react'
import { RecordRequestError, request } from '../records'
import { publication, publishable, type WorkingCopy } from './card-layout-model'
import { quiet } from './runtime'
import { useLayoutCreation } from './layout-creation'
import { layoutDependencies, parseLayout, type Schema } from './schema'

type Edit = WorkingCopy & {
  queryKey: string[]
  template?: string
  revision: string
}

type Options = {
  schema: Schema
  csrfToken: string
  admin: boolean
  editing: boolean
  disabled?: boolean
  configure: (active: boolean) => void
  publishing?: (busy: boolean) => void
  onLayoutChange?: (dirty: boolean) => void
}

// Both the card and the relation editor publish the same versioned document.
export async function publishLayout(client: QueryClient, schema: Schema, csrfToken: string, path: string, edit: Edit) {
  const { queryKey, template, revision, version } = edit
  if (revision !== schema.revision) throw new RecordRequestError(409)
  const fields = layoutDependencies(edit.layout)
  const content = parseLayout(edit.layout, fields, schema)
  if (!content) throw new Error('Invalid layout')
  await client.cancelQueries({ queryKey })
  const baseline = client.getQueryData(queryKey)
  const result = publication.parse(await request(path, {
    method: 'PUT', csrfToken, body: { fields, revision, version, content },
  }))
  const layout = parseLayout(result.content, result.fields, schema)
  if (!layout || result.revision !== revision) throw new RecordRequestError(409)
  const data = { version: result.version, layout, template }
  // A replacement or deletion can arrive through the live channel first.
  // Version zero is also valid for the inherited layout after a deletion.
  if (client.getQueryData(queryKey) === baseline && !client.isFetching({ queryKey })) client.setQueryData(queryKey, data)
  else await client.invalidateQueries({ queryKey })
}

type Document = { edit: Edit; schema: Schema; initial?: Edit['layout']; stale?: boolean }

// A layout path can outlive the card that opened it. Parse and publish each
// document against its own schema, even after switching objects or templates.
function useDocuments(csrfToken: string, admin: boolean, local?: Options) {
  const client = useQueryClient()
  const { editing, onLayoutChange } = local ?? {}
  const [drafts, setDrafts] = useState(() => new Map<string, Document>())
  const creation = useLayoutCreation(csrfToken)
  const dirty = drafts.size > 0 || creation.dirty
  const valid = useMemo(() => [...drafts.values()].every(({ edit, schema, stale }) =>
    !stale && edit.revision === schema.revision && publishable(edit.layout, schema)), [drafts])
  const observeSchema = useCallback((object: string, revision: string) => {
    setDrafts(previous => {
      let next = previous
      for (const [path, document] of previous) {
        if (document.schema.object !== object || document.stale || document.edit.revision === revision) continue
        if (next === previous) next = new Map(previous)
        next.set(path, { ...document, stale: true })
      }
      return next
    })
  }, [])
  useLayoutEffect(() => {
    // A standalone editor belongs to one card. The workspace owns its copies
    // independently of card mount, focus and local editing state.
    if (editing === false && dirty) {
      setDrafts(new Map())
      creation.cancel()
    }
    if (editing !== undefined) onLayoutChange?.(editing && dirty)
  }, [editing, onLayoutChange, dirty])

  const publish = useMutation({
    ...quiet,
    onMutate: () => local?.publishing?.(true),
    onSettled: () => local?.publishing?.(false),
    mutationFn: async () => {
      if (!admin) throw new RecordRequestError(403)
      if (!valid) throw new RecordRequestError(409)
      // A retry after a partial failure must only submit the remaining documents.
      for (const [path, { edit, schema }] of drafts) {
        await publishLayout(client, schema, csrfToken, path, edit)
        setDrafts(previous => {
          const next = new Map(previous)
          next.delete(path)
          return next
        })
      }
      // Metadata advances the catalog revision. Finish versioned layout
      // writes first so a retry never resubmits those that succeeded.
      await creation.save()
    },
    onSuccess: () => local?.configure(false),
  })
  return {
    dirty, valid, publish, observeSchema, creation: creation.editor,
    draft(path: string) { return drafts.get(path)?.edit },
    change(path: string, edit: Edit, schema: Schema, initial?: Edit['layout']) {
      if (!admin || publish.isPending) return
      setDrafts(previous => {
        const original = previous.get(path)
        if (original?.stale) return previous
        const baseline = original?.initial ?? initial
        const next = new Map(previous)
        if (baseline && replaceEqualDeep(baseline, edit.layout) === baseline) next.delete(path)
        else next.set(path, { edit, schema: original?.schema ?? schema, initial: baseline })
        return next
      })
    },
    cancel() {
      if (publish.isError) {
        for (const { edit } of drafts.values()) void client.invalidateQueries({ queryKey: edit.queryKey })
      }
      publish.reset()
      creation.cancel()
      setDrafts(new Map())
    },
  }
}

export function useLayoutDrafts(csrfToken: string, admin: boolean) {
  return useDocuments(csrfToken, admin)
}

export const LayoutDraftsContext = createContext<(ReturnType<typeof useLayoutDrafts> & { editing?: boolean; saving?: boolean }) | undefined>(undefined)

export function useLayoutSession(options: Options) {
  const { schema, admin, csrfToken, editing, disabled, configure } = options
  const shared = useContext(LayoutDraftsContext)
  const local = useDocuments(csrfToken, admin, shared ? undefined : options)
  const documents = shared ?? local
  const { observeSchema } = documents
  useLayoutEffect(() => {
    observeSchema(schema.object, schema.revision)
  }, [observeSchema, schema.object, schema.revision])
  return {
    shared: !!shared,
    publish: documents.publish,
    valid: documents.valid,
    draft: documents.draft,
    creation: admin && editing && !disabled && !shared?.saving && !documents.publish.isPending
      ? documents.creation(schema) : undefined,
    change(path: string, edit: Edit, initial?: Edit['layout']) {
      if (admin && editing && !disabled && !shared?.saving) documents.change(path, edit, schema, initial)
    },
    cancel() {
      if (!shared) local.cancel()
      configure(false)
    },
  }
}
