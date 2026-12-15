import { setupI18n } from '@lingui/core'
import { useMemo } from 'react'
import en from '../../resources/i18n/en/pipelines.json'
import ru from '../../resources/i18n/ru/pipelines.json'
import { useBuilderLabels } from './BuilderFields'

export function usePipelineLabels(dark: boolean) {
  const { i18n, action, input, primary } = useBuilderLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useMemo(() => setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } }), [locale])
  return { t: (key: keyof typeof en) => labels._(key), locale, input, action, primary }
}
