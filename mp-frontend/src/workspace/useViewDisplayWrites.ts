import { useRef, useState } from 'react'
import { usePageAutosave } from './AutosaveNavigation'
import { RecordRequestError } from '../records'
import { viewDisplay, type ViewSettings } from './record-view-settings'
import { useViewWrite, type Saved } from './saved-views'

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
  const { write } = useViewWrite(object, csrfToken)
  const pending = useRef(new Map<string, Draft>())
  const [drafts, setDrafts] = useState(new Map<string, Draft>())
  usePageAutosave(drafts.size > 0, [...drafts.values()].some(draft => !!draft.error))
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
        const result = await write({ ...current.value, version })
        version = result.version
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
