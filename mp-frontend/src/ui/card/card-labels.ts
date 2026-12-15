import { setupI18n } from '@lingui/core'
import { useMemo } from 'react'
import bodyEn from '../../../resources/i18n/en/card-body.json'
import bodyRu from '../../../resources/i18n/ru/card-body.json'
import fieldsEn from '../../../resources/i18n/en/fields.json'
import fieldsRu from '../../../resources/i18n/ru/fields.json'
import en from '../../../resources/i18n/en/card.json'
import ru from '../../../resources/i18n/ru/card.json'
import type { InterfaceLocale } from '../InterfaceSettings'
import { primitiveMessages } from '../primitive-preview'
import { frameMessages } from './card-frame-labels'

const messages = {
  en: { ...primitiveMessages.en, ...fieldsEn, ...frameMessages.en, ...en, ...bodyEn },
  ru: { ...primitiveMessages.ru, ...fieldsRu, ...frameMessages.ru, ...ru satisfies typeof en, ...bodyRu satisfies typeof bodyEn },
}

export function useCardLabels(locale: InterfaceLocale) {
  return useMemo(() => {
    const i18n = setupI18n({ locale, messages })
    return (key: keyof typeof messages.en) => i18n._(key)
  }, [locale])
}

export type CardLabels = ReturnType<typeof useCardLabels>
