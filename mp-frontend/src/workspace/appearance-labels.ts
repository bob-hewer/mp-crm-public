import type en from '../../resources/i18n/en/shell-settings.json'
import type primitives from '../../resources/i18n/en/primitives.json'
import type scale from '../../resources/i18n/en/type-scale.json'
import { componentI18n, useTranslationRevision } from '../i18n'
import type { InterfaceLocale } from '../ui/InterfaceSettings'

export function useAppearanceLabels(locale: InterfaceLocale) {
  useTranslationRevision()
  const labels = componentI18n(locale, 'type-scale', 'primitives', 'shell-settings')
  return (key: keyof typeof en | keyof typeof primitives | keyof typeof scale) => labels._(key)
}
