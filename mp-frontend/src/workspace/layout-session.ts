import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useMemo, useState } from 'react'
import { RecordRequestError, request } from '../records'
import { publication, publishable, type WorkingCopy } from './card-layout-model'
import { quiet } from './runtime'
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
  const result = publication.parse(await request(path, {
    method: 'PUT', csrfToken, body: { fields, revision, version, content },
  }))
  const layout = parseLayout(result.content, result.fields, schema)
  if (!layout || result.revision !== revision) throw new RecordRequestError(409)
  const data = { version: result.version, layout, template }
  client.setQueryData(queryKey, data)
}

// Keep edits bound to their original document even if the task’s selected
// template changes while its card is open.
export function useLayoutSession({ schema, csrfToken, admin, editing, configure, publishing, onLayoutChange }: Options) {
  const client = useQueryClient()
  const [drafts, setDrafts] = useState(() => new Map<string, Edit>())
  useLayoutEffect(() => {
    // The host can also end editing when reloading a failed record.
    if (!editing && drafts.size) setDrafts(new Map())
    onLayoutChange?.(editing && drafts.size > 0)
  }, [editing, drafts.size, onLayoutChange])

  function end() {
    configure(false)
    setDrafts(new Map())
  }
  const publish = useMutation({
    ...quiet,
    onMutate: () => publishing?.(true),
    onSettled: () => publishing?.(false),
    mutationFn: async () => {
      if (!admin) throw new RecordRequestError(403)
      // A retry after a partial failure must only submit the remaining documents.
      for (const [path, edit] of drafts) {
        await publishLayout(client, schema, csrfToken, path, edit)
        setDrafts(previous => {
          const next = new Map(previous)
          next.delete(path)
          return next
        })
      }
    },
    onSuccess: end,
  })
  const valid = useMemo(() => [...drafts.values()].every(item =>
    item.revision === schema.revision && publishable(item.layout, schema)), [drafts, schema])

  return {
    publish, valid,
    draft(path: string) { return drafts.get(path) },
    change(path: string, edit: Edit) {
      if (!admin || publish.isPending) return
      setDrafts(previous => new Map(previous).set(path, edit))
    },
    cancel() {
      if (publish.isError) {
        for (const { queryKey } of drafts.values()) void client.invalidateQueries({ queryKey })
      }
      publish.reset()
      end()
    },
  }
}
