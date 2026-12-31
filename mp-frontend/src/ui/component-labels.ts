import type { Values } from '@lingui/core'
import { useMemo } from 'react'
import { componentI18n, useTranslationRevision } from '../i18n'

// A new translator identity also refreshes memoized columns and menu items.
export function useComponentLabels<Key extends string>(locale: string, ...sources: string[]) {
  const i18n = componentI18n(locale, ...sources)
  const revision = useTranslationRevision()
  return useMemo(() => (key: Key, values?: Values) => i18n._(key, values), [i18n, revision])
}
