import { setupI18n } from '@lingui/core'
import { compileCatalog } from '../../i18n-catalog'
import { useMemo } from 'react'
import en from '../../../resources/i18n/en/card-choices.json'
import ru from '../../../resources/i18n/ru/card-choices.json'
import type { InterfaceLocale } from '../InterfaceSettings'

const messages = { en: compileCatalog(en), ru: compileCatalog(ru satisfies typeof en) }

export function useCardChoiceLabels(locale: InterfaceLocale) {
  return useMemo(() => {
    const i18n = setupI18n({ locale, messages })
    return (key: keyof typeof en, params?: { name: string }) => i18n._(key, params)
  }, [locale])
}
