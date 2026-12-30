import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request } from '../records'
import { manager, setting, sourceFor, type Definition } from './builder-model'
import { usePublication } from './builder-publication'
import { useSubject } from './runtime'
import { relationCreationAllowed, type Schema } from './schema'

type Change = {
  object: string
  revision: string
  field: string
  allowed: boolean
}

export type LayoutCreation = {
  value: (field: string) => boolean
  change: (field: string, allowed: boolean) => void
}

// Every placement (including a create card or another template) addresses
// one field in the same versioned metadata document.
export function useLayoutCreation(csrfToken: string) {
  const client = useQueryClient()
  const subject = useSubject()
  const [changes, setChanges] = useState(() => new Map<string, Change>())
  const first = changes.values().next().value
  const publication = usePublication(first?.object ?? '', csrfToken, async () => {
    setChanges(new Map())
    await Promise.all(['builder', 'catalog', 'schema'].map(key =>
      client.invalidateQueries({ queryKey: ['crm', key, subject] })))
  })
  function editor(schema: Schema): LayoutCreation {
    const initial = (name: string) => relationCreationAllowed(schema.fields[name]?.settings?.allowCreateRelation)
    const key = (field: string) => schema.object + '.' + field
    return {
      value: field => changes.get(key(field))?.allowed ?? initial(field),
      change(field, allowed) {
        setChanges(previous => {
          const next = new Map(previous)
          if (initial(field) === allowed) next.delete(key(field))
          else next.set(key(field), { object: schema.object, revision: schema.revision, field, allowed })
          return next
        })
      },
    }
  }
  return {
    editor, dirty: !!first, cancel: () => setChanges(new Map()),
    async save() {
      if (!first) return
      const catalog = manager.parse(await request('admin/metadata', { method: 'GET' }))
      if (catalog.revision !== first.revision) throw new RecordRequestError(409)
      const objects: Record<string, Definition> = {}
      const signal = new AbortController().signal
      for (const { object, revision, field, allowed } of changes.values()) {
        if (revision !== first.revision) throw new RecordRequestError(409)
        const item = catalog.objects.find(item => item.key === object)
        const entry = item?.fields?.find(entry => entry.key === field)
        if (!item?.open || !entry?.open || !setting(entry, 'allowCreateRelation')?.editable) throw new RecordRequestError(403)
        // Like the relation editor, never replace an object from a filtered
        // projection. Factory objects use their explicit override source.
        const source = objects[item.key] ?? (item.instance === false ? item.overrideSource :
          await sourceFor(item.key, csrfToken, signal))
        const original = source?.fields?.[field]
        if (!original) throw new RecordRequestError(409)
        objects[item.key] = { ...source, fields: { ...source?.fields, [field]: {
          ...original, settings: { ...original.settings, allowCreateRelation: allowed },
        } } }
      }
      await publication.mutateAsync({ objects, revision: first.revision })
    },
  }
}
