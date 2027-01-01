import { replaceEqualDeep } from '@tanstack/react-query'
import { IconRestore } from '@tabler/icons-react'
import { useLayoutEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { useEntryPreferences } from '../entry-preferences'
import { editThemeValues } from '../theme'
import { useDraftGuard } from '../unsaved'
import { ButtonControl } from '../ui/ActionControls'
import { calendarFormats, firstDaysOfWeek } from '../ui/calendar-values'
import { CalendarControl } from '../ui/CalendarControl'
import { ComboboxControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { currencyChoices, currencyCodes, currencyLabels } from '../ui/currencies'
import { availableCountry, phoneRegions } from '../ui/phone-regions'
import { InterfaceSettings } from '../ui/InterfaceSettings'
import { Alert, MessageDialog, SaveFeedback } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { CalendarTimingFields } from './CalendarTimingFields'
import { Appearance } from './Appearance'
import { resetShell } from './appearance-model'
import { Choice, Toggle, useBuilderLabels } from './BuilderFields'
import { LocaleAvailability, LocaleChoice } from './LocaleChoices'
import { NotificationSettings } from './NotificationSettings'
import { usePersonalLabels } from './Personal'
import { usePageAutosave, useSettingsDraft } from './AutosaveNavigation'
import { mergeSettings } from './merge-settings'
import { PreferenceFeedback, PreferenceComparison, PreferenceReview } from './PreferenceFeedback'
import { usePreferenceAutosave } from './usePreferenceAutosave'
import { useSettingTarget } from './setting-target'
import { useInputLabels } from './input-labels'
import {
  dayStart, incompatibleDefaults, LocaleConflict, phoneFormats, resolvePreferences, systemZone, widths, zones,
  type WorkspaceSnapshot, type CalendarTiming, type CurrencyDefaults, type PersonalSettings, type PhoneDefaults, type useWorkspacePreferences,
} from './preferences'

type Props = {
  page: 'general' | 'preferences' | 'notifications'
  csrfToken: string
  appearance: ReturnType<typeof useEntryPreferences>
  preferences: ReturnType<typeof useWorkspacePreferences>
}

function TimeZoneField({ dark, title, value, fallback, change }: {
  dark: boolean; title: string; value?: string; fallback: string; change: (timeZone?: string) => void
}) {
  const { t } = useBuilderLabels(dark)
  return <CrmField standalone dark={dark} label={title} fieldType="enum" widthUnits="full">
    {control => <ComboboxControl {...control} width="full" items={[fallback, ...zones]}
      value={value ?? fallback} emptyLabel={t('empty')}
      onValueChange={next => { if (next) change(next === fallback ? undefined : next) }} />}
  </CrmField>
}

function FirstDayField({ dark, value, change }: {
  dark: boolean; value: PersonalSettings['firstDayOfWeek']; change: (day: PersonalSettings['firstDayOfWeek']) => void
}) {
  const { i18n } = useBuilderLabels(dark)
  return <Choice dark={dark} label={i18n._('settings.firstDayOfWeek')} items={firstDaysOfWeek} value={value}
    display={key => i18n._('settings.' + key)} change={key => {
      const day = firstDaysOfWeek.find(value => value === key)
      if (day) change(day)
    }} />
}

type SharedDefaults = PhoneDefaults & CurrencyDefaults & Pick<PersonalSettings, 'firstDayOfWeek'> & { timeZone?: string; calendarTiming: CalendarTiming }

function WorkspaceDefaults({ base, appearance, pending, save, recovered, initial, clear }: {
  recovered?: Partial<SharedDefaults>; initial?: Partial<SharedDefaults>; clear: () => void
  base: SharedDefaults; appearance: Props['appearance']; pending: boolean; save: (patch: Partial<SharedDefaults>) => void
}) {
  const { dark, locale } = appearance
  const target = useSettingTarget()
  const { i18n, primary, action, t } = useBuilderLabels(dark)
  // Pin only the settings actually edited. Unrelated remote changes stay
  // visible and are preserved when the user confirms the new revision.
  const [{ patch, original }, setEdit] = useState<{ patch: Partial<SharedDefaults>; original: Partial<SharedDefaults> }>({
    patch: recovered ?? {},
    // Independent edits start from the effective value, even when the
    // server omits the default from its sparse preferences document.
    original: recovered ? { ...Object.fromEntries(Object.entries(base).filter(([key]) => Object.hasOwn(recovered, key))), ...initial } : {},
  })
  const [review, ask] = useState(!!initial)
  const draft = { ...base, ...patch }
  const { conflicts } = mergeSettings({ ...base, ...original }, draft, base)
  const invalid = incompatibleDefaults(draft, patch)
  for (const key of invalid) {
    if (!conflicts.some(item => item.path[0] === key)) conflicts.push({ path: [key], local: draft[key], remote: base[key] })
  }
  function change<K extends keyof SharedDefaults>(key: K, value: SharedDefaults[K]) {
    setEdit(previous => {
      const patch = { ...previous.patch, [key]: value }
      const original = { [key]: base[key], ...previous.original }
      if (replaceEqualDeep(base[key], value) === base[key]) {
        delete patch[key]
        delete original[key]
      }
      return { patch, original }
    })
  }
  const discard = () => {
    if (recovered) clear()
    setEdit({ patch: {}, original: {} })
  }
  function submit(next: Partial<SharedDefaults>) {
    ask(false)
    discard()
    if (Object.keys(next).length) save(next)
  }
  const label = (id: string) => i18n._('settings.' + id)
  const currencies = currencyLabels(locale)
  const regions = phoneRegions[locale]
  const dirty = Object.keys(patch).length > 0
  useSettingsDraft(dirty)
  // Reverting the final recovered edit to the current server value also
  // releases the failed autosave that would otherwise block navigation.
  useLayoutEffect(() => {
    if (recovered && !dirty) clear()
  }, [recovered, dirty, clear])
  return <section className="grid gap-3" inert={pending}>
    <div ref={target('crmZone')}><TimeZoneField dark={dark} title={label('crmZone')} value={draft.timeZone}
      fallback={label('browserDefault') + ' · ' + systemZone} change={zone => change('timeZone', zone)} /></div>
    <div ref={target('firstDayOfWeek')}><FirstDayField dark={dark} value={draft.firstDayOfWeek}
      change={day => change('firstDayOfWeek', day)} /></div>
    <CalendarTimingFields dark={dark} value={draft.calendarTiming} change={pair => change('calendarTiming', pair)} />
    <h2 ref={target('currencies')} className="font-semibold">{label('currencies')}</h2>
    <div ref={target('availableCurrencies')}><LocaleAvailability dark={dark} label={label('availableCurrencies')}
      items={currencyCodes} labels={currencies} fallback={label('allCurrencies')} value={draft.availableCurrencies}
      change={codes => {
        change('availableCurrencies', codes)
        if (draft.defaultCurrency && !currencyChoices(codes).includes(draft.defaultCurrency)) change('defaultCurrency', undefined)
      }} /></div>
    <div ref={target('availableCountries')}><LocaleAvailability dark={dark} label={label('availableCountries')}
      items={regions.codes} labels={regions.labels} fallback={label('allCountries')} value={draft.availableCountries}
      change={codes => {
        change('availableCountries', codes)
        if (draft.defaultCountry && !availableCountry(codes, draft.defaultCountry)) change('defaultCountry', undefined)
      }} /></div>
    <div ref={target('defaultCurrency')}><LocaleChoice dark={dark} label={label('defaultCurrency')}
      items={currencyChoices(draft.availableCurrencies)} labels={currencies} fallback={label('noCurrency')}
      value={draft.defaultCurrency} change={code => change('defaultCurrency', code)} /></div>
    <div ref={target('region')}><LocaleChoice dark={dark} label={label('region')}
      items={regions.choices(draft.availableCountries)} labels={regions.labels}
      fallback={label('noRegion')} value={draft.defaultCountry} change={code => change('defaultCountry', code)} /></div>
    <p className="text-sm text-muted">{label('localeFields')}{' '}
      <Link className="font-medium text-accent hover:text-accent/80" to="/crm/settings">{t('objects')}</Link>
    </p>
    <h2 ref={target('phones')} className="font-semibold">{label('phones')}</h2>
    <div ref={target('displayFormat')}><Choice dark={dark} label={label('displayFormat')} value={draft.displayFormat} items={phoneFormats}
      display={label} change={value => {
        const displayFormat = phoneFormats.find(item => item === value)
        if (displayFormat) change('displayFormat', displayFormat)
      }} /></div>
    {conflicts.length > 0 ? <SaveFeedback dark={dark} tone="error" title={label('workspaceConflict')}
      description={<PreferenceComparison dark={dark} locale={locale} conflicts={conflicts} patch={draft} />}>
      <ButtonControl label={label('discard')} appearance={action} onClick={discard} />
    </SaveFeedback> : null}
    {review && conflicts.length > 0 && !invalid.length && <PreferenceReview key={JSON.stringify(conflicts)}
      dark={dark} locale={locale} conflicts={conflicts} patch={patch} apply={submit} cancel={() => ask(false)} />}
    <ButtonControl label={label('save')} appearance={primary} className="justify-self-end"
      disabled={!dirty || pending || !!invalid.length} onClick={() => conflicts.length ? ask(true) : submit(patch)} />
  </section>
}

const interfaceKeys = ['interfaceMode', 'accentColor', 'kanbanColumnWidth', 'taskDayStart', 'timeZone', 'firstDayOfWeek'] as const
export function Settings({ appearance, preferences, page, csrfToken }: Props) {
  const target = useSettingTarget()
  const general = page === 'general'
  const { read, save } = preferences
  const { dark, locale } = appearance
  const { i18n, t, action, problem } = useBuilderLabels(dark)
  const notifications = usePersonalLabels(dark)
  const input = useInputLabels()
  const label = (id: string) => i18n._('settings.' + id)
  const [reset, confirm] = useState(false)
  const [time, setTime] = useState<string>()
  const unsavedTheme = !!appearance.issue && Object.keys(appearance.issue.edit.patch).length > 0
  const layer = general ? 'workspace' : 'personal'
  const workspace = usePreferenceAutosave<WorkspaceSnapshot, Partial<PersonalSettings & SharedDefaults>>(read.data, {
    revision: data => data[layer].revision,
    write: (base, patch) => save.mutateAsync({ layer, patch, base }),
    read: async () => {
      const fresh = await read.refetch({ throwOnError: true })
      if (!fresh.data) throw fresh.error
      return fresh.data
    },
    // Two first-time subscribers may start with no overrides. Compare each
    // channel to the actual default instead of treating it as a new value.
    values: (data, patch) => patch.notifications ?
      { ...data.personal.values, notifications: resolvePreferences(data).notifications } : data[layer].values,
  })
  usePageAutosave(workspace.pending || time !== undefined, !!workspace.draft?.failure || time !== undefined)
  useDraftGuard(save.isPending || unsavedTheme)
  const { data, edit } = workspace
  if (!data) return read.isError ? <div className="shell-page grid content-start justify-items-start gap-2">
    <Alert dark={dark} tone="error" title={label('unknownFormat')} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void read.refetch()} />
  </div> : <ShellLoading>{t('loading')}</ShellLoading>
  // Keep the proposed value through the request and a rejected revision.
  // A deleted override must fall through to the current workspace default.
  // A 409 can leave a default outside the other editor's new selection.
  // Return the merged edit to the form instead of retrying a hidden value.
  const failure = workspace.draft?.failure
  const recovered = general && (failure?.reason instanceof LocaleConflict || failure?.conflicts) ? workspace.draft?.patch : undefined
  const clear = () => { workspace.discard(); save.reset() }
  const overrides = recovered ? data[layer].values : editThemeValues(data[layer].values, workspace.draft?.patch ?? {})
  const values = resolvePreferences({ ...data, [layer]: { ...data[layer], values: overrides } })
  function setting(key: keyof PersonalSettings, title: string, field: ReactNode) {
    const incomplete = key === 'taskDayStart' && time !== undefined
    return <div ref={target(key)} className="flex items-end gap-1">
      <div className="min-w-0 flex-1">{field}</div>
      <ButtonControl iconOnly leading={<IconRestore />} appearance={action}
        label={label(incomplete ? 'discardChanges' : 'reset') + ' · ' + title}
        disabled={!incomplete && !Object.hasOwn(overrides, key)}
        onClick={() => incomplete ? setTime(undefined) : edit({ [key]: undefined })} />
    </div>
  }
  const resetTheme = (key: 'mode' | 'locale', title: string) =>
    <ButtonControl iconOnly leading={<IconRestore />} appearance={action} label={label('reset') + ' · ' + title}
      disabled={appearance.overrides[key] === undefined} onClick={() => appearance.reset(key)} />
  const defaults = resolvePreferences({ ...data, personal: { revision: 0, values: {} },
    workspace: general ? { ...data.workspace, values: overrides } : data.workspace })
  return <div className="shell-page">
    <div className="grid max-w-xl grid-cols-1 gap-4">
      <PreferenceFeedback dark={dark} locale={locale} theme={appearance.autosave}
        workspace={recovered ? undefined : { ...workspace, discard: clear }} />
      {read.isError && !workspace.pending && <Alert dark={dark} tone="error" dismiss={false} title={problem(read.error)}
        description={<ButtonControl label={t('retry')} appearance={action} disabled={read.isFetching} onClick={() => void read.refetch()} />} />}
      {page === 'preferences' && <>
        <p className="text-sm text-muted">{label('personalOnly')}</p>
        <h2 ref={target('appearance')} className="font-semibold">{label('appearance')}</h2>
      </>}
      {page !== 'notifications' && <Appearance general={general} appearance={appearance}
        accent={general ? defaults.accentColor : preferences.values.accentColor} />}
      <div className="grid gap-4" inert={!!appearance.preview}>
        {page === 'notifications' ?
          setting('notifications', notifications.t('notifications'), <NotificationSettings dark={dark} csrfToken={csrfToken}
            value={values.notifications} change={notifications => edit({ notifications })} />) : general ? <>
          {data.canManage && <WorkspaceDefaults key={recovered ? 'review' : 'edit'} recovered={recovered} initial={failure?.original} clear={clear}
            appearance={appearance} pending={!recovered && workspace.pending} save={edit}
            base={{ defaultCurrency: values.defaultCurrency, availableCurrencies: values.availableCurrencies,
              firstDayOfWeek: defaults.firstDayOfWeek, calendarTiming: defaults.calendarTiming,
              availableCountries: values.availableCountries, defaultCountry: values.defaultCountry, displayFormat: values.displayFormat,
              timeZone: typeof overrides.timeZone === 'string' && zones.includes(overrides.timeZone) ? overrides.timeZone : undefined }} />}
        </> : <>
          <div ref={target('enhancedFocus')}>
            <Toggle dark={dark} label={label('enhancedFocus')} checked={appearance.enhancedFocus}
              change={enabled => appearance.autosave.edit({ enhancedFocus: enabled || undefined })} />
          </div>
          <div ref={target('mode')}><InterfaceSettings {...appearance} only="mode" renderReset={resetTheme} /></div>
          <h2 ref={target('languageRegion')} className="font-semibold">{label('languageRegion')}</h2>
          <div ref={target('locale')} className="flex flex-wrap items-center gap-3">
            <InterfaceSettings {...appearance} only="locale" renderReset={resetTheme} />
            <span ref={target('dateFormat')} className="text-sm text-muted">{label('dateFormat')} · {calendarFormats[locale].example}</span>
          </div>
          {setting('timeZone', label('zone'), <TimeZoneField dark={dark} title={label('zone')}
            value={Object.hasOwn(overrides, 'timeZone') ? values.timeZone : undefined}
            fallback={label('inheritZone') + ' · ' + defaults.timeZone} change={timeZone => edit({ timeZone })} />)}
          {setting('firstDayOfWeek', label('firstDayOfWeek'), <FirstDayField dark={dark} value={values.firstDayOfWeek}
            change={firstDayOfWeek => edit({ firstDayOfWeek })} />)}
          <h2 ref={target('work')} className="font-semibold">{label('work')}</h2>
          {setting('kanbanColumnWidth', label('kanbanWidth'), <Choice dark={dark} label={label('kanbanWidth')}
            items={widths.map(String)} value={String(values.kanbanColumnWidth)}
            change={width => edit({ kanbanColumnWidth: Number(width) })} />)}
          {setting('taskDayStart', label('taskStart'), <CrmField standalone dark={dark} widthUnits="full" fieldType="time"
            label={label('taskStart')} issue={time !== undefined && !dayStart.test(time) ? label('timeInvalid') : undefined}>
            {control => <CalendarControl {...control} t={input.t} locale={locale} kind="time" value={time ?? values.taskDayStart}
              onValueChange={value => {
                if (!dayStart.test(value)) { setTime(value); return }
                setTime(undefined)
                edit({ taskDayStart: value })
              }} />}
          </CrmField>)}
          <ButtonControl label={label('resetAll')} disabled={!appearance.snapshot} className="max-w-full justify-self-start whitespace-normal! h-auto! min-h-control-md" appearance={action}
            onClick={() => confirm(true)} />
          <MessageDialog open={reset} dark={dark} size="md" tone="warning" title={label('resetConfirm')} cancelLabel={t('cancel')}
            onClose={() => confirm(false)} confirm={{ label: label('reset'), onClick: () => {
              confirm(false)
              setTime(undefined)
              edit(Object.fromEntries(interfaceKeys.map(key => [key, undefined])))
              appearance.autosave.edit({
                ...resetShell(appearance.snapshot?.personal.values ?? {}), mode: undefined, locale: undefined, enhancedFocus: undefined,
              })
            } }} />
        </>}
      </div>
    </div>
  </div>
}
