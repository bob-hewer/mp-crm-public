import { useEffect } from 'react'
import { z } from 'zod'
import { globalCalendar, type GlobalCalendar } from './calendar-model'
import { usePersonalDocument, type WorkspacePreferences } from './record-view-settings'
import { useWorkspaceState } from './workspace-state'

const hidden = globalCalendar.shape.hidden.unwrap()
const pendingFilters = z.strictObject({ before: hidden.array(), hidden }).nullable()

function same(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

// A refresh can interrupt the queued preference PUTs between two clicks.
// Keep only the checkbox keys, and restore them only over a known earlier
// selection. A different selection from the server takes precedence.
export function useCalendarFilters(preferences: WorkspacePreferences) {
  const document = usePersonalDocument('calendar', globalCalendar, preferences)
  const [pending, remember] = useWorkspaceState('calendar.pendingFilters', pendingFilters, null)
  const saved = document.current?.hidden ?? []
  const ready = !!preferences.read.data && !!document.current && !document.failure
  const restore = pending && ready && !same(pending.hidden, saved) && pending.before.some(value => same(value, saved))
  useEffect(() => {
    if (pending && ready && !document.busy && !restore) remember(null)
  }, [pending, ready, restore, document.busy, remember])
  const current = restore && pending ? { ...document.current, hidden: pending.hidden } : document.current
  function setDraft(next: GlobalCalendar) {
    const selection = next.hidden ?? []
    if (!same(selection, current?.hidden ?? [])) {
      const before = pending?.before ?? []
      remember({ hidden: selection, before: before.some(value => same(value, saved)) ? before : [...before, saved] })
    }
    document.setDraft(next)
  }
  async function reload() {
    remember(null)
    await document.reload()
  }
  return { current, setDraft, failure: document.failure, reload }
}
