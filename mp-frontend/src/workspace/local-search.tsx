import { createContext, useContext, useState, type ReactNode } from 'react'
import type { LiveQuery } from '../record-live'
import type { TableScroll } from '../ui/records/table-window'
import type { TagSelection } from './RecordTagFilters'
import type { Preset } from './filter-model'
import type { InterfaceLocale } from '../ui/InterfaceSettings'
import { LocalSearch } from '../ui/shell/ShellSearch'

export type ListPosition = TableScroll & { pages?: { criteria: string; starts: number[] } }

type ListQuery = {
  entry: string
  revision: string
  filters: { filter?: object; quick?: Preset[]; assigned?: TagSelection }
  tags: Record<string, Preset[]>
  sort?: { key: string; order?: LiveQuery['sort'] }
  view: string
  scroll: ListPosition
}
type DirectoryPosition = { search: string; offset: number; top: number }
export const ListQueries = createContext<{
  entry: string; tasks: ListPosition; queries: Map<string, ListQuery>; directories: Map<string, DirectoryPosition>
} | undefined>(undefined)

function useTerms() {
  return useState<Record<string, string>>({})
}

const LocalSearchContext = createContext<ReturnType<typeof useTerms> | null>(null)

// Settings tabs can switch objects, unmounting their tables. Keep search text
// in this workspace only, outside history, persisted views and session storage.
export function LocalSearchProvider({ children, entry = '' }: { children: ReactNode; entry?: string }) {
  const [tasks] = useState<ListPosition>({})
  const [queries] = useState(() => new Map<string, ListQuery>())
  const [directories] = useState(() => new Map<string, DirectoryPosition>())
  return <ListQueries value={{ entry, tasks, queries, directories }}>
    <LocalSearchContext value={useTerms()}>{children}</LocalSearchContext>
  </ListQueries>
}

export function useLocalSearch(scope: string) {
  const local = useTerms()
  const [terms, update] = useContext(LocalSearchContext) ?? local
  return [terms[scope] ?? '', (value: string) => update(previous => ({ ...previous, [scope]: value }))] as const
}

export function SettingsSearch({ scope, dark, locale }: { scope: string; dark: boolean; locale: InterfaceLocale }) {
  const [value, onSearch] = useLocalSearch(scope)
  return <LocalSearch dark={dark} locale={locale} value={value} onSearch={onSearch} />
}
