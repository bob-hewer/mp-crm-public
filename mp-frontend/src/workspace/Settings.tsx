import { IconRestore } from '@tabler/icons-react'
import { useState, type ReactNode } from 'react'
import { getCountries, getCountryCallingCode } from 'react-phone-number-input'
import { Link } from 'react-router'
import type { useEntryPreferences } from '../entry-preferences'
import { editThemeValues } from '../theme'
import { useDraftGuard } from '../unsaved'
import { ButtonControl } from '../ui/ActionControls'
import { calendarFormats } from '../ui/calendar-values'
import { CalendarControl } from '../ui/CalendarControl'
import { ComboboxControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { InterfaceSettings } from '../ui/InterfaceSettings'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Appearance } from './Appearance'
import { resetShell } from './appearance-model'
import { Choice, useBuilderLabels } from './BuilderFields'
import { NotificationSettings } from './NotificationSettings'
import { usePersonalLabels } from './Personal'
import { useInputLabels } from './input-labels'
import {
  dayStart, phoneFormats, resolvePreferences, systemZone, widths, zones,
  type PersonalSettings, type PhoneDefaults, type useWorkspacePreferences,
} from './preferences'

type Props = {
  page: 'general' | 'preferences' | 'notifications'
  csrfToken: string
  appearance: ReturnType<typeof useEntryPreferences>
  preferences: ReturnType<typeof useWorkspacePreferences>
}

function PhoneSettings({ preferences, appearance }: Omit<Props, 'page' | 'csrfToken'>) {
  const { dark, locale } = appearance
  const { i18n, primary } = useBuilderLabels(dark)
  const { read, save, values } = preferences
  const [draft, setDraft] = useState<PhoneDefaults>({ defaultCountry: values.defaultCountry, displayFormat: values.displayFormat })
  const label = (id: string) => i18n._('settings.' + id)
  const countries = new Intl.DisplayNames(locale, { type: 'region' })
  const options = getCountries().map(code => ({
    code, label: (countries.of(code) ?? code) + ' +' + getCountryCallingCode(code),
  })).sort((a, b) => a.label.localeCompare(b.label, locale))
  const dirty = values.defaultCountry !== draft.defaultCountry || values.displayFormat !== draft.displayFormat
  useDraftGuard(dirty)
  return <section className="grid gap-3">
    <h2 className="font-semibold">{label('phones')}</h2>
    <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={label('region')}>
      {control => <ComboboxControl {...control} width="full" emptyLabel={label('noRegion')}
        items={[label('noRegion'), ...options.map(item => item.label)]}
        value={options.find(item => item.code === draft.defaultCountry)?.label ?? label('noRegion')}
        onValueChange={value => {
          if (value) setDraft({ ...draft, defaultCountry: options.find(item => item.label === value)?.code })
        }} />}
    </CrmField>
    <Choice dark={dark} label={label('displayFormat')} value={draft.displayFormat} items={phoneFormats}
      display={label} change={value => {
        const displayFormat = phoneFormats.find(item => item === value)
        if (displayFormat) setDraft({ ...draft, displayFormat })
      }} />
    <ButtonControl label={label('save')} appearance={primary} className="justify-self-end"
      disabled={!dirty || save.isPending} onClick={() => {
        if (read.data) save.mutate({ base: read.data, layer: 'workspace', patch: draft })
      }} />
  </section>
}

const interfaceKeys = ['interfaceMode', 'accentColor', 'kanbanColumnWidth', 'taskDayStart', 'timeZone'] as const
export function Settings({ appearance, preferences, page, csrfToken }: Props) {
  const general = page === 'general'
  const { read, save, conflict } = preferences
  const { dark, locale } = appearance
  const { i18n, t, action, problem } = useBuilderLabels(dark)
  const notifications = usePersonalLabels(dark)
  const input = useInputLabels()
  const label = (id: string) => i18n._('settings.' + id)
  const [reset, confirm] = useState(false)
  const [time, setTime] = useState<string>()
  const unsavedTheme = !!appearance.issue && Object.keys(appearance.issue.edit.patch).length > 0
  useDraftGuard(time !== undefined || save.isPending || save.isError || unsavedTheme)
  const data = read.data
  if (!data) return read.isError ? <div className="grid justify-items-start gap-2 p-4">
    <Alert dark={dark} tone="error" title={label('unknownFormat')} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void read.refetch()} />
  </div> : <ShellLoading>{t('loading')}</ShellLoading>
  // Keep the proposed value through the request and a rejected revision.
  // A deleted override must fall through to the current workspace default.
  const pending = (save.isPending || save.isError) && save.variables.layer === 'personal' ? save.variables.patch : {}
  const values = resolvePreferences({ ...data, personal: { ...data.personal, values: editThemeValues(data.personal.values, pending) } })
  const busy = save.isPending || read.isFetching
  const edit = (patch: Partial<PersonalSettings>) => {
    if (!busy) save.mutate({ layer: 'personal', patch, base: data })
  }
  async function reload(reapply: boolean) {
    const previous = save.variables
    const fresh = await read.refetch()
    if (!fresh.data || fresh.isError) return
    if (!reapply) setTime(undefined)
    if (reapply && previous) save.mutate({ ...previous, base: fresh.data })
    else save.reset()
  }
  function setting(key: keyof PersonalSettings, title: string, field: ReactNode) {
    return <div className="flex items-end gap-1">
      <div className="min-w-0 flex-1">{field}</div>
      <ButtonControl iconOnly leading={<IconRestore />} appearance={action} label={label('reset') + ' · ' + title}
        disabled={!Object.hasOwn(data?.personal.values ?? {}, key)} onClick={() => {
          if (key === 'taskDayStart') setTime(undefined)
          edit({ [key]: undefined })
        }} />
    </div>
  }
  const resetTheme = (key: 'mode' | 'locale', title: string) =>
    <ButtonControl iconOnly leading={<IconRestore />} appearance={action} label={label('reset') + ' · ' + title}
      disabled={appearance.overrides[key] === undefined} onClick={() => appearance.reset(key)} />
  const system = label('system') + ' · ' + systemZone
  return <div className="min-h-0 flex-1 overflow-auto p-4">
    <div className="grid max-w-xl gap-4">
      {(read.isError || save.isError) && <Alert dark={dark} tone="error" dismiss={false}
        title={conflict && !read.isError ? label('workspaceConflict') : problem(read.error ?? save.error)}
        description={<span className="flex flex-wrap gap-1">
          <ButtonControl label={label('discard')} appearance={action} disabled={busy} onClick={() => void reload(false)} />
          {save.isError && <ButtonControl label={conflict ? label('retry') : t('retry')} appearance={action}
            disabled={busy} onClick={() => void reload(true)} />}
        </span>} />}
      {page === 'preferences' && <>
        <p className="text-sm text-muted">{label('personalOnly')}</p>
        <h2 className="font-semibold">{label('appearance')}</h2>
      </>}
      {page !== 'notifications' && <Appearance general={general} appearance={appearance}
        accent={general ? resolvePreferences({ ...data, personal: { revision: 0, values: {} } }).accentColor : preferences.values.accentColor} />}
      <div className="grid gap-4" inert={busy || save.isError || !!appearance.preview || unsavedTheme || appearance.saving}>
        {page === 'notifications' ?
          setting('notifications', notifications.t('notifications'), <NotificationSettings dark={dark} csrfToken={csrfToken}
            value={values.notifications} change={notifications => edit({ notifications })} />) : general ? <>
          {data.canManage && <>
            <PhoneSettings key={data.workspace.revision} appearance={appearance} preferences={preferences} />
            <section className="grid justify-items-start gap-2">
              <h2 className="font-semibold">{label('currencies')}</h2>
              <p className="text-sm text-muted">{label('currencyField')}</p>
              <Link className="font-medium text-accent hover:text-accent/80" to="/crm/settings">{t('objects')}</Link>
            </section>
          </>}
        </> : <>
          <InterfaceSettings {...appearance} only="mode" renderReset={resetTheme} />
          <h2 className="font-semibold">{label('languageRegion')}</h2>
          <div className="flex flex-wrap items-center gap-3">
            <InterfaceSettings {...appearance} only="locale" renderReset={resetTheme} />
            <span className="text-sm text-muted">{label('dateFormat')} · {calendarFormats[locale].example}</span>
          </div>
          {setting('timeZone', label('zone'), <CrmField standalone dark={dark} label={label('zone')} fieldType="enum" widthUnits="full">
            {control => <ComboboxControl {...control} width="full" items={[system, ...zones.slice(1)]}
              value={values.timeZone === systemZone ? system : values.timeZone} emptyLabel={t('empty')}
              onValueChange={timeZone => { if (timeZone) edit({ timeZone: timeZone === system ? systemZone : timeZone }) }} />}
          </CrmField>)}
          <h2 className="font-semibold">{label('work')}</h2>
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
          <ButtonControl label={label('resetAll')} className="max-w-full justify-self-start whitespace-normal! h-auto! min-h-control-md" appearance={action}
            onClick={() => confirm(true)} />
          <MessageDialog open={reset} dark={dark} size="md" tone="warning" title={label('resetConfirm')} cancelLabel={t('cancel')}
            onClose={() => confirm(false)} confirm={{ label: label('reset'), onClick: () => {
              confirm(false)
              setTime(undefined)
              edit(Object.fromEntries(interfaceKeys.map(key => [key, undefined])))
              void appearance.apply({ layer: 'personal', base: appearance.snapshot, patch: {
                ...resetShell(appearance.snapshot?.personal.values ?? {}), mode: undefined, locale: undefined,
              } })
            } }} />
        </>}
      </div>
    </div>
  </div>
}
