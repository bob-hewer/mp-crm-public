import { useComponentLabels } from '../component-labels'
import type en from '../../../resources/i18n/en/card-choices.json'
import type { InterfaceLocale } from '../InterfaceSettings'

export function useCardChoiceLabels(locale: InterfaceLocale): (key: keyof typeof en, params?: { name: string }) => string {
  return useComponentLabels(locale, 'card-choices')
}
