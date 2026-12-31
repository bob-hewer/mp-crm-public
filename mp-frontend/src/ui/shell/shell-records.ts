import { addDays, addHours, setDate, startOfDay } from 'date-fns'
import { useMemo, useState } from 'react'
import type { InterfaceLocale } from '../InterfaceSettings'
import { searchRecords, useSearchLabels, type ObjectKey, type SearchRecord } from './search-data'
import { previewUsers } from './shell-views'

export const stages = { new: 'blue', offer: 'violet', negotiation: 'amber', active: 'cyan', won: 'emerald' } as const
export type Stage = keyof typeof stages
// End is exclusive, including events that finish at the next local midnight.
export type CalendarRange = { date: Date; end: Date; allDay: boolean }
export type Row = SearchRecord & CalendarRange & {
  stage: Stage
  amount: number
  owner: string
  ownerKey: string
  parentId?: string
}
type Assignment = Partial<Pick<Row, 'stage' | 'ownerKey' | 'parentId'> & CalendarRange>
// Day of month, or today for a visible example in Day and Week. Omit the hour for all-day events.
const deals = [
  ['active', 180000, 3], ['negotiation', 48000, 7, 11], ['new', 30000, 10], ['won', 92000, 14],
  ['offer', 64000, null, 10], ['active', 152000, 18], ['negotiation', 125000, 23, 14], ['new', 38000, 26],
] as const

// Sample numbers within one object. Some links cross stage or owner boundaries
// so switching the grouping reveals different parts of the same tree.
const sampleParents: Partial<Record<number, number>> = { 4: 1, 6: 1, 3: 6, 8: 3, 5: 2, 7: 2 }

function sampleRange(today: Date, day: number | null, hour?: number): CalendarRange {
  const date = startOfDay(day === null ? today : setDate(today, day))
  if (hour === undefined) return { date, end: addDays(date, 1), allDay: true }
  date.setHours(hour)
  return { date, end: addHours(date, 2), allDay: false }
}

// The sample records belong to the mounted workspace. Moving between groups
// changes the same record in every view, including search and the open card.
export function useShellRecords(locale: InterfaceLocale) {
  const [added, setAdded] = useState<SearchRecord[]>([])
  const [changes, setChanges] = useState<Record<string, Assignment>>({})
  const [today] = useState(() => new Date())
  const people = useSearchLabels(locale)
  const originals = useMemo(() => {
    return [...searchRecords(locale), ...added].map<Row>(record => {
      const [stage, amount, day, hour] = deals[record.index] ?? ['new', 0, null]
      const user = previewUsers[record.index % previewUsers.length]
      const team = record.object === 'team' && record.detail
      const parent = sampleParents[record.index + 1]
      return {
        ...record, stage, amount, ...sampleRange(today, day, hour),
        parentId: parent === undefined ? undefined : record.object + '-' + parent,
        ownerKey: team ? 'owner-' + record.id : user, owner: team || people(user),
      }
    })
  }, [locale, people, added, today])

  const records = useMemo(() => {
    const names = new Map(originals.map(row => [row.ownerKey, row.owner]))
    return originals.map(row => {
      const change = changes[row.id]
      if (!change) return row
      const owner = names.get(change.ownerKey ?? row.ownerKey) ?? row.owner
      return { ...row, ...change, owner, detail: row.object === 'team' ? owner : row.detail }
    })
  }, [originals, changes])

  function create(object: ObjectKey, title: string, detail: string) {
    const index = records.filter(record => record.object === object).length
    const row = { id: crypto.randomUUID(), object, index, title, detail }
    setAdded(previous => [...previous, row])
    return row
  }

  function assign(id: string, change: Assignment) {
    setChanges(previous => ({ ...previous, [id]: { ...previous[id], ...change } }))
  }

  return { records, originals, today, create, assign }
}
