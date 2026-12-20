import { createContext, useContext, useState, type ReactNode } from 'react'
import type { InterfaceLocale } from '../ui/InterfaceSettings'
import { LocalSearch } from '../ui/shell/ShellSearch'

function useTerms() {
  return useState<Record<string, string>>({})
}

const LocalSearchContext = createContext<ReturnType<typeof useTerms> | null>(null)

// Settings tabs can switch objects, unmounting their tables. Keep search text
// in this workspace only, outside history, persisted views and session storage.
export function LocalSearchProvider({ children }: { children: ReactNode }) {
  return <LocalSearchContext value={useTerms()}>{children}</LocalSearchContext>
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
