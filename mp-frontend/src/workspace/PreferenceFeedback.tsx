import { useEffect, useEffectEvent, useState } from 'react'
import { EditCancelled } from '../compare-edit'
import { useEditConflict } from '../ui/EditConflict'
import { resolveSettings } from './resolve-settings'
import { ButtonControl } from '../ui/ActionControls'
import { SaveFeedback } from '../ui/feedback/Feedback'
import type { InterfaceLocale } from '../ui/InterfaceSettings'
import { useLabels } from '../ui/primitive-preview'
import { useShellLabels } from '../ui/shell/shell-labels'
import { useBuilderLabels } from './BuilderFields'
import type { SettingConflict } from './merge-settings'
import type { ThemePatch } from '../theme'
import type { usePreferenceAutosave } from './usePreferenceAutosave'

type Status = Pick<ReturnType<typeof usePreferenceAutosave>, 'pending' | 'saved' | 'draft' | 'retry' | 'discard' | 'resolve'>

export function PreferenceFeedback({ dark, locale, theme, workspace }: {
  dark: boolean; locale: InterfaceLocale; theme: Status; workspace?: Status
}) {
  const { i18n, action, t } = useBuilderLabels(dark)
  const label = (id: string) => i18n._('settings.' + id)
  const [cancelled, pause] = useState<NonNullable<Status['draft']>['failure']>()
  const pending = theme.pending || !!workspace?.pending
  // Changing pages must not replay an earlier success. Both documents
  // participate in one notification when the last request finishes.
  const [before, setBefore] = useState({ theme: theme.saved, workspace: workspace?.saved })
  useEffect(() => {
    if (pending) setBefore({ theme: theme.saved, workspace: workspace?.saved })
  }, [pending])
  if (!pending) {
    const changed = theme.saved && theme.saved !== before.theme || workspace?.saved && workspace.saved !== before.workspace
    return changed ? <SaveFeedback dark={dark} tone="success" title={label('preferencesSaved')} /> : null
  }
  function error(status?: Status) {
    const draft = status?.draft
    if (!draft?.failure || !status) return null
    const { conflicts } = draft.failure
    if (conflicts && draft.failure !== cancelled && (status === theme || !theme.draft?.failure?.conflicts)) {
      return <PreferenceReview key={JSON.stringify([conflicts, draft.patch])} dark={dark} locale={locale}
        conflicts={conflicts} patch={draft.patch} apply={status.resolve} cancel={() => pause(draft.failure)} />
    }
    const title = status === theme ? conflicts ? 'themeConflict' : 'themeFailed' :
      conflicts ? 'workspaceConflict' : 'workspaceFailed'
    return <SaveFeedback dark={dark} tone="error" title={label(title)}
      description={conflicts && <PreferenceComparison dark={dark} locale={locale} conflicts={conflicts} patch={draft.patch} />}>
      <ButtonControl label={label(conflicts ? 'discard' : 'discardChanges')} appearance={action} onClick={status.discard} />
      <ButtonControl label={conflicts ? label('retry') : t('retry')} appearance={action} onClick={conflicts ? () => pause(undefined) : status.retry} />
    </SaveFeedback>
  }
  return <>{error(theme)}{error(workspace)}</>
}

function usePreferenceLabels(dark: boolean, locale: InterfaceLocale) {
  const { i18n } = useBuilderLabels(dark)
  const label = (id: string) => i18n._('settings.' + id)
  const text = useLabels(locale)
  const shell = useShellLabels(locale)
  const fields: Record<string, string> = {
    'light.roles.primary': label('accentColor') + ' · ' + text('light'),
    'dark.roles.primary': label('accentColor') + ' · ' + text('dark'),
    enhancedFocus: label('enhancedFocus'), mode: text('themeChoice'), locale: text('languageChoice'), 'sizes.menu': shell('resize'),
    timeZone: label('zone'), taskDayStart: label('taskStart'), kanbanColumnWidth: label('kanbanWidth'),
    firstDayOfWeek: label('firstDayOfWeek'), calendarTiming: label('calendarTiming'),
    availableCurrencies: label('availableCurrencies'), defaultCurrency: label('defaultCurrency'),
    notifications: label('notifications'), availableCountries: label('availableCountries'),
    defaultCountry: label('region'), displayFormat: label('displayFormat'),
  }
  function format(key: string, value: unknown) {
    if (value === undefined) return '—'
    if (key === 'calendarTiming' && Array.isArray(value)) {
      return ['resizeStep', 'defaultDuration'].map((key, index) =>
        label(key) + ' · ' + i18n._('settings.calendarMinutes', { count: value[index] })).join(', ')
    }
    if (key === 'mode' && (value === 'light' || value === 'dark' || value === 'system')) {
      return text(value === 'system' ? 'systemTheme' : value)
    }
    if (key === 'displayFormat' && typeof value === 'string') return label(value)
    if (key === 'firstDayOfWeek' && (value === 'monday' || value === 'sunday')) return label(value)
    if (key === 'locale' && (value === 'ru' || value === 'en')) return text(value === 'ru' ? 'russian' : 'english')
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  return { fields, format }
}

type Comparison<P = ThemePatch> = { dark: boolean; locale: InterfaceLocale; conflicts: SettingConflict[]; patch: P }

export function PreferenceReview<P extends ThemePatch>({ dark, locale, conflicts, patch, apply, cancel }: Comparison<P> & {
  apply: (patch: P) => void; cancel: () => void
}) {
  const { choose, dialog } = useEditConflict(dark, locale)
  const { fields, format } = usePreferenceLabels(dark, locale)
  const review = useEffectEvent(async (current: () => boolean) => {
    try {
      const result = await resolveSettings(patch, conflicts, ({ path: [key, ...tail], local, remote }) =>
        choose({ label: [fields[key] ?? key, ...tail].join(' · '), local: format(key, local), remote: format(key, remote) }), 'patch')
      if (current()) apply(result)
    } catch (error) {
      if (!(error instanceof EditCancelled)) throw error
      if (current()) cancel()
    }
  })
  useEffect(() => {
    let current = true
    void review(() => current)
    return () => { current = false }
  }, [])
  return dialog
}

export function PreferenceComparison({ dark, locale, conflicts, patch }: Comparison) {
  const { b } = useBuilderLabels(dark)
  const { fields, format } = usePreferenceLabels(dark, locale)
  return conflicts.map(({ path, remote }) => {
    const [key] = path
    return <div key={JSON.stringify(path)}>
      <strong>{fields[key] ?? path.join(' · ')}</strong>
      <p>{b('serverValue')} · {format(key, remote)}</p>
      <p>{b('draftValue')} · {format(key, patch[key])}</p>
    </div>
  })
}
