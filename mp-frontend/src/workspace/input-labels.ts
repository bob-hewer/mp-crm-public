import { useMemo } from 'react'
import type en from '../../resources/i18n/en/fields.json'
import type primitives from '../../resources/i18n/en/primitives.json'
import { useComponentLabels } from '../ui/component-labels'
import { feedbackLabels } from '../ui/feedback/messages'
import { useFieldPresentation } from '../ui/field-presentation'

export function useInputLabels(language?: 'en' | 'ru') {
  const presentation = useFieldPresentation()
  const locale = language ?? (presentation.locale === 'en' ? 'en' : 'ru')
  const t = useComponentLabels<keyof typeof en | keyof typeof primitives>(locale, 'primitives', 'fields')
  return useMemo(() => ({ locale, t, feedback: feedbackLabels(locale) }), [locale, t])
}
