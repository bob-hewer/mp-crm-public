import type { z } from 'zod'
import { request, type recordDraft, type RecordValues } from '../records'
import type { RelationPreview } from '../relations'
import type { CalendarRange } from '../ui/shell/shell-records'
import { calendarPreset, configuredSource, defaultMapping, taskCalendarSource, type CalendarSource, type GlobalCalendar } from './calendar-model'
import { canCreateManually, type CatalogItem } from './schema'
import { editableTaskField } from './task-model'

type Form = {
  draft: z.infer<typeof recordDraft>
  presetRevision: number
  edits: RecordValues
  previews: Record<string, RelationPreview>
}
export type CalendarCreation = { range: CalendarRange; forms: Map<string, Form> }

export type CalendarPicker = {
  choices: { key: string; label: string }[]
  initial: Form
  hasOtherEdits: boolean
  switching: boolean
  failed: boolean
  select: (key: string, current: Form) => void
  discardOthers: () => void
}

// A task is a single creation target even if several list filters are active.
// In the global calendar its destination is always Inbox.
export function calendarTargets(sources: CalendarSource[], catalog: CatalogItem[], zone: string, settings?: GlobalCalendar) {
  return sources.flatMap(({ schema, taskScope }) => {
    if (taskScope && taskScope !== 'inbox') return []
    const key = schema.object
    const item = catalog.find(entry => entry.object === key)
    if (!item || (taskScope ? !item.actions.includes('create') || !editableTaskField(schema, 'name', true) : !canCreateManually(item))) return []
    const mapping = settings?.objects?.[key] ?? defaultMapping(schema)
    const source = taskScope ? taskCalendarSource(schema, taskScope) : mapping && configuredSource(schema, mapping)
    if (!source) return []
    const preset = calendarPreset(schema, source, zone)
    return preset ? [{ key, label: item.label || key, preset }] : []
  })
}

// Discard only drafts that belong to this selection. A concurrent edit in a
// different tab changes the revision and must survive this cleanup.
export function discardAlternatives(forms: Map<string, Form>, selected: string, csrfToken: string) {
  for (const [object, { draft: { id, revision } }] of forms) {
    if (object === selected) continue
    void request('records/' + object + '/drafts/' + id + '?revision=' + revision, { method: 'DELETE', csrfToken })
      .catch(() => { /* An unreachable private draft expires on the server. */ })
  }
}
