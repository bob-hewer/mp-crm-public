import { componentI18n } from '../i18n'
import type en from '../../resources/i18n/en/pipelines.json'
import { useBuilderLabels } from './BuilderFields'

export function usePipelineLabels(dark: boolean) {
  const { i18n, action, input, primary } = useBuilderLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = componentI18n(locale, 'pipelines')
  return { t: (key: keyof typeof en) => labels._(key), locale, input, action, primary }
}
