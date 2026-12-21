import { useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { RecordRequestError, request } from '../records'
import { viewDisplay, type ViewSettings } from './record-view-settings'
import { useSubject } from './runtime'
import { view, type Saved, type Views } from './saved-views'

type Draft = { value: Saved; error?: unknown }
type Appearance = Pick<Saved, 'display' | 'sort'>

export function savedDisplay(options: ViewSettings) {
  const { columns: _columns, filterFavorites: _stars, listOrder: _order, sort: _sort, ...rest } = options
  if (rest.filterId === null) delete rest.filterId
  return viewDisplay.parse(rest)
}

// Rapid changes to one tab share its last acknowledged version. Never rebase
// a rejected draft on another editor's version without reviewing the result.
export function useViewDisplayWrites(object: string, csrfToken: string) {
  const client = useQueryClient()
  const subject = useSubject()
  const pending = useRef(new Map<string, Draft>())
  const [drafts, setDrafts] = useState(new Map<string, Draft>())
  function refresh() { setDrafts(new Map(pending.current)) }
  function update(stored: Saved, change: Appearance) {
    const prior = pending.current.get(stored.id)
    const value = { ...prior?.value ?? stored, ...change }
    const conflict = prior?.error instanceof RecordRequestError && prior.error.status === 409
    pending.current.set(stored.id, { value, error: conflict ? prior.error : undefined })
    refresh()
    if (!prior || prior.error && !conflict) void flush(value)
  }
  async function flush(start: Saved) {
    const { id } = start
    let version = start.version
    try {
      while (pending.current.has(id)) {
        const current = pending.current.get(id)!
        const { name, scope, columns, filter, sort, display, taskBoard } = current.value
        const result = view.parse(await request('records/' + object + '/views/' + id, {
          method: 'PUT', csrfToken, body: { name, scope, version, columns, filter, sort, display, taskBoard },
        }))
        version = result.version
        client.setQueryData<Views>(['crm', 'views', subject, object], data => data && { ...data,
          items: data.items.map(item => item.id === id && item.version <= version ? result : item) })
        if (pending.current.get(id) === current) pending.current.delete(id)
      }
    } catch (error) {
      const current = pending.current.get(id)
      if (current) pending.current.set(id, { value: { ...current.value, version }, error })
    } finally {
      refresh()
    }
  }
  return { drafts, update, discard(id: string) {
    if (pending.current.get(id)?.error) pending.current.delete(id)
    refresh()
  } }
}
