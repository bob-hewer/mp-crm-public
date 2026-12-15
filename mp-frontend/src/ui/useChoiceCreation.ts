import type { Combobox } from '@base-ui/react/combobox'
import { useState } from 'react'

export type ChoiceCreation = {
  label: string
  unavailable?: readonly string[]
  onCreate: (name: string) => void
}

// A command cannot be a valid catalog key. It is handled before a value
// reaches the field, including when Enter selects the highlighted row.
const command = ':create'

export function useChoiceCreation(items: readonly string[], display: (key: string) => string, create?: ChoiceCreation) {
  // An empty search is distinct from an idle control displaying its selection.
  const [query, setQuery] = useState<string | null>(null)
  if (!create) return
  const name = query?.trim() ?? ''
  const normalize = (value: string) => value.trim().toLowerCase()
  const search = normalize(name)
  const matches = (label: string) => normalize(label) === search
  const exact = search && items.find(key => matches(display(key)))
  const unavailable = !!search && create.unavailable?.some(matches)
  const filtered = !query ? items : !search || unavailable ? [] : [
    ...(exact ? [exact] : Array.from(name).length <= 120 ? [command] : []),
    ...items.filter(key => key !== exact && normalize(display(key)).includes(search)),
  ]
  return {
    query,
    root: {
      filter: null, items: filtered,
      onInputValueChange(value: string, details: Combobox.Root.ChangeEventDetails) {
        setQuery(details.reason === 'input-change' ? value : null)
      },
      onOpenChange(open: boolean) { if (!open) setQuery(null) },
    },
    caption: (key: string) => key === command ? create.label + ' · ' + name : undefined,
    handle(key?: string | null) {
      if (key !== command) return false
      create.onCreate(name)
      setQuery(null)
      return true
    },
  }
}
