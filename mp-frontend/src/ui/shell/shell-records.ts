import { setDate } from 'date-fns'
import { useMemo, useState } from 'react'
import type { InterfaceLocale } from '../InterfaceSettings'
import { searchLabels, searchRecords, type ObjectKey, type SearchRecord } from './search-data'
import { previewUsers } from './shell-views'

export const stages = { new: 'blue', offer: 'violet', negotiation: 'amber', active: 'cyan', won: 'emerald' } as const
export type Stage = keyof typeof stages
export type Row = SearchRecord & { stage: Stage; amount: number; owner: string; ownerKey: string; date: Date }
type Assignment = Partial<Pick<Row, 'stage' | 'ownerKey'>>
const deals = [
  ['active', 180000, 3], ['negotiation', 48000, 7], ['new', 30000, 10], ['won', 92000, 14],
  ['offer', 64000, 14], ['active', 152000, 18], ['negotiation', 125000, 23], ['new', 38000, 26],
] as const

// The sample records belong to the mounted workspace. Moving between groups
// changes the same record in every view, including search and the open card.
export function useShellRecords(locale: InterfaceLocale) {
  const [added, setAdded] = useState<SearchRecord[]>([])
  const [changes, setChanges] = useState<Record<string, Assignment>>({})
  const { originals, today } = useMemo(() => {
    const people = searchLabels(locale)
    const today = new Date()
    const originals = [...searchRecords(locale), ...added].map<Row>(record => {
      const [stage, amount, day] = deals[record.index] ?? ['new', 0, today.getDate()]
      const user = previewUsers[record.index % previewUsers.length]
      const team = record.object === 'team' && record.detail
      return {
        ...record, stage, amount, date: setDate(today, day),
        ownerKey: team ? 'owner-' + record.id : user, owner: team || people(user),
      }
    })
    return { originals, today }
  }, [locale, added])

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
