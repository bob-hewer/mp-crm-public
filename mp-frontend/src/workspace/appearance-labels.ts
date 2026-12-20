import { setupI18n } from '@lingui/core'
import { useMemo } from 'react'
import en from '../../resources/i18n/en/shell-settings.json'
import ru from '../../resources/i18n/ru/shell-settings.json'
import { primitiveMessages } from '../ui/primitive-preview'
import type { InterfaceLocale } from '../ui/InterfaceSettings'

const messages = { en: { ...primitiveMessages.en, ...en }, ru: { ...primitiveMessages.ru, ...ru satisfies typeof en } }

export function useAppearanceLabels(locale: InterfaceLocale) {
  const labels = useMemo(() => setupI18n({ locale, messages }), [locale])
  return (key: keyof typeof messages.en) => labels._(key)
}
