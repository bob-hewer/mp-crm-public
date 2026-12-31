import { I18nProvider } from '@lingui/react'
import { act, render, renderHook, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { applyTranslations, createI18n } from '../i18n'
import { useAppearanceLabels } from './appearance-labels'
import { useInputLabels } from './input-labels'
import { usePersonalLabels } from './Personal'
import { usePlanningLabels } from './planning-labels'
import { usePipelineLabels } from './pipeline-labels'
import { defaultPipelineLabel } from './pipeline'
import { PipelineCanvas } from './PipelineCanvas'
import { scheduleText } from './schedule'
import { definitionFieldCaption, fieldCaption, titleName } from './builder-model'

it('updates mounted workspace labels and restores factory text on reset', () => {
  const i18n = createI18n(['en'])
  const { result } = renderHook(() => [
    useAppearanceLabels('en')('settingsTitle'),
    useInputLabels('en').t('about_short_text'),
    usePersonalLabels(false).t('title'),
    usePlanningLabels(false).t('availability'),
    usePipelineLabels(false).t('primary'),
    defaultPipelineLabel('en'),
  ], { wrapper: ({ children }) => <I18nProvider i18n={i18n}>{children}</I18nProvider> })
  const original = result.current
  try {
    act(() => applyTranslations(i18n, { en: {
      'shell-settings.settingsTitle': 'Theme', 'fields.about_short_text': 'Short note',
      'personal.title': 'My space', 'planning.availability': 'Available hours', 'pipelines.primary': 'Main flow',
    } }))
    expect(result.current).toEqual(['Theme', 'Short note', 'My space', 'Available hours', 'Main flow', 'Main flow'])
  } finally {
    act(() => applyTranslations(i18n))
  }
  expect(result.current).toEqual(original)
})

it('formats schedule roles and duration units from the active catalog', () => {
  const i18n = createI18n(['en'])
  const display = () => scheduleText({ start: 'from', duration: 'length' }, { from: '2026-02-01', length: 3723 }, 'en', 'UTC')
  const original = display()
  try {
    applyTranslations(i18n, { en: {
      'tasks.field.start': 'From', 'tasks.duration.hour': '{count}h', 'tasks.duration.minute': '{count}m',
      'tasks.duration.second': '{count}s',
    } })
    expect(display()).toMatch(/^From .+ · 1h 2m 3s$/)
  } finally {
    applyTranslations(i18n)
  }
  expect(display()).toBe(original)
})

it('uses translated builder defaults while retaining authored captions', () => {
  const i18n = createI18n(['en'])
  try {
    applyTranslations(i18n, { en: {
      'builder.defaultTitle': 'Subject', 'builder.scheduleStartField': 'Starts at', 'pipelines.stage': 'Step',
    } })
    expect(titleName({ key: 'name' }, 'en')).toBe('Subject')
    expect(titleName({ key: 'name', label: 'Topic' }, 'en')).toBe('Topic')
    expect(definitionFieldCaption('Project', {}, 'scheduleStart', 'en')).toBe('Starts at')
    expect(definitionFieldCaption('Project', {}, 'stage', 'en')).toBe('Step')
    const project = { key: 'Project', open: true, addFields: true, addRelations: true }
    const stage = { key: 'stage', open: true }
    expect(fieldCaption(project, stage, 'en', undefined, true)).toBe('Stage')
    const fields = { stage: { type: 'enum', settings: { label: 'Custom step' } } }
    expect(definitionFieldCaption('Project', { fields }, 'stage', 'en')).toBe('Custom step')
  } finally {
    applyTranslations(i18n)
  }
})

it('localizes keyboard instructions and the accessible name of a pipeline diagram', async () => {
  const i18n = createI18n(['en'])
  applyTranslations(i18n, { en: {
    'pipelines.canvasLabel': 'Flow chart', 'pipelines.nodeHelp': 'Choose a phase with Enter',
  } })
  try {
    render(<I18nProvider i18n={i18n}>
      <PipelineCanvas dark={false} graph={{ field: 'step', stages: [{ key: 'start', kind: 'start' }], transitions: [] }}
        name={key => key} color={() => undefined} stage={() => {}} edge={() => {}} />
    </I18nProvider>)
    expect(screen.getByLabelText('Flow chart')).toBeDefined()
    expect(await screen.findByText('Choose a phase with Enter')).toBeDefined()
  } finally {
    act(() => applyTranslations(i18n))
  }
})
