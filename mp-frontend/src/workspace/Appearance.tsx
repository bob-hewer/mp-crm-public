import { IconChevronDown, IconRestore } from '@tabler/icons-react'
import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { Tabs, TabsContent } from '../components/ui/tabs'
import { useAppearanceLabels } from './appearance-labels'
import { useSettingRequest, useSettingTarget } from './setting-target'
import { useWorkspaceState } from './workspace-state'
import { ThemeReview, type useEntryPreferences } from '../entry-preferences'
import { editThemeValues, ThemeRequestError, type ThemePatch, type ThemeSnapshot } from '../theme'
import { PreferenceReview } from './PreferenceFeedback'
import { useSettingsDraft } from './AutosaveNavigation'
import { ButtonControl } from '../ui/ActionControls'
import { ColorPicker, useColorIconLabels } from '../ui/ColorIconField'
import { PreviewSizeRow } from '../ui/FloatingPreviewPanel'
import { calendarFormats } from '../ui/calendar-values'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { SaveFeedback } from '../ui/feedback/Feedback'
import { color, themePalettes, type Tone } from '../ui/order-theme'
import { ShellColorRow, ShellPalettes } from '../ui/shell/ShellPalettes'
import { colorRoles, groupsByTab, initialShell, shellColors, shellVariables, sizeBounds } from '../ui/shell/shell-theme'
import { Choice, useBuilderLabels } from './BuilderFields'
import { resetShell, resolveShell, schemes } from './appearance-model'

const sections = ['sizes', 'colors'] as const
type Props = { general: boolean; appearance: ReturnType<typeof useEntryPreferences>; accent?: Tone['palette'] }

function Sections({ scope, dark, label, items }: { scope: string; dark: boolean; label: string; items: { key: string; name: string; content: ReactNode }[] }) {
  const [saved, select] = useWorkspaceState('settings.appearance.' + scope, z.string(), items[0].key)
  const request = useSettingRequest()
  const target = useSettingTarget()
  const parent = scope.split('.')[1]
  const requested = parent ? request?.[0] === parent && request[1] : request?.[0]
  const desired = items.find(item => item.key === requested)?.key
  useLayoutEffect(() => {
    if (desired) select(desired)
  }, [request, desired, select])
  const selected = items.some(item => item.key === saved) ? saved : items[0].key
  return <Tabs value={selected} onValueChange={select} className="grid min-w-0 grid-cols-1">
    <ViewTabList dark={dark} reveal={selected} label={label} variant="pill" tone="neutral">
      {items.map(({ key, name }) => <ViewTab key={key} value={key} name={name} active={selected === key} />)}
    </ViewTabList>
    {items.map(({ key, content }) => <TabsContent key={key} value={key} ref={target(parent ? parent + '.' + key : key)} className="grid min-w-0 grid-cols-1 gap-2 text-base">
      {content}
    </TabsContent>)}
  </Tabs>
}

export function Appearance({ general, appearance, accent }: Props) {
  const { snapshot, issue, saving, apply, setPreview, dark, locale } = appearance
  const { i18n, action, primary, t } = useBuilderLabels(dark)
  const text = useAppearanceLabels(locale)
  const colorName = useColorIconLabels(locale)
  const target = useSettingTarget()
  const label = (id: string) => i18n._('settings.' + id)
  const [proposal, edit] = useState<{ patch: ThemePatch; base?: ThemeSnapshot }>()
  const patch = proposal?.patch
  const dirty = !!patch && Object.keys(patch).length > 0
  useSettingsDraft(dirty, dirty && saving)
  const [mode, changeMode] = useState<typeof schemes[number]>()
  const layer = general ? 'shared' : 'personal'
  const request = useSettingRequest()
  useLayoutEffect(() => {
    if (sections.some(section => section === request?.[0])) {
      changeMode(dark ? 'dark' : 'light')
      edit(previous => previous ?? { patch: {} })
    } else {
      // A same-page search may target an input hidden by the preview.
      // Suspend the preview without dropping the explicit patch.
      changeMode(undefined)
    }
  }, [request])
  // Display and compare all fields against one revision. A background
  // refresh can revoke access immediately, even while a draft is open.
  const original = snapshot && (!general || snapshot.canManage) ? proposal?.base ?? snapshot : undefined
  const base = general ? original?.theme : original?.personal
  const draft = useMemo(() => {
    if (!original || !base || !patch) return
    // The common preview must not inherit the administrator's personal values.
    const values = editThemeValues(base.values, patch)
    const proposed = general ? { ...original, theme: { ...original.theme, values }, personal: { revision: 0, values: {} } }
      : { ...original, personal: { ...base, values } }
    return { values, shell: resolveShell(proposed, accent) }
  }, [original, base, patch, general, accent])

  useLayoutEffect(() => {
    if (!draft || !mode) return
    setPreview({
      dark: mode === 'dark', shell: draft.shell,
      setWidth: width => {
        if (!saving && !issue && base) update('sizes.menu', Math.round(width))
      },
    })
    return () => setPreview(undefined)
  }, [draft, setPreview, mode, saving, issue])

  function close() {
    edit(undefined)
    changeMode(undefined)
  }
  const review = issue?.error instanceof ThemeReview ? issue.error : undefined
  async function recover(reapply: boolean, replacement?: ThemePatch) {
    if (!issue) return
    const saved = await apply(!reapply ? { layer: 'personal', patch: {} } : review ?
      { ...issue.edit, patch: replacement ?? review.patch, base: review.current, refresh: false } : { ...issue.edit, refresh: true })
    if (saved && patch) close()
  }
  const conflict = issue?.error instanceof ThemeRequestError && issue.error.status === 409
  const error = issue && (review ? <PreferenceReview key={JSON.stringify([review.current.theme.revision, review.current.personal.revision])}
    dark={dark} locale={locale} conflicts={review.conflicts} patch={review.patch}
    cancel={appearance.dismissIssue} apply={patch => void recover(true, patch)} /> :
    <SaveFeedback dark={dark} tone="error" title={label(conflict ? 'themeConflict' : 'themeFailed')}>
      <ButtonControl label={label('discard')} appearance={action} disabled={saving} onClick={() => void recover(false)} />
      {!!Object.keys(issue.edit.patch).length && <ButtonControl label={label('retry')} appearance={action}
        disabled={saving} onClick={() => void recover(true)} />}
    </SaveFeedback>)
  if (!base) return error ?? null
  const values = draft?.values ?? base.values
  function update(key: string, value: ThemePatch[string]) {
    edit(current => {
      const next = { ...current?.patch, [key]: value }
      if (value === base?.values[key]) delete next[key]
      // The other layer can refresh while this draft is open. Keep the
      // revision that was actually visible when the first key was edited.
      return { patch: next, base: Object.keys(next).length ? current?.base ?? snapshot : undefined }
    })
  }
  const actions = <>
    <ButtonControl label={t('cancel')} appearance={action} onClick={close} />
    <ButtonControl label={label('saveAppearance')} appearance={primary} disabled={!dirty}
      onClick={async () => { if (proposal && await apply({ ...proposal, layer })) close() }} />
  </>
  function resetButton(key: string, title: string) {
    return <ButtonControl key={key} appearance={action} label={label('reset') + ' · ' + title}
      iconOnly leading={<IconRestore />} disabled={!Object.hasOwn(values, key)} onClick={() => update(key, undefined)} />
  }
  function row(key: string, anchor: string, title: string, content: ReactNode) {
    return <div key={key} ref={target(anchor)} className="flex min-w-0 items-center gap-1">
      <div className="min-w-0 flex-1">{content}</div>
      {resetButton(key, title)}
    </div>
  }
  const defaults = resetShell(values)
  const shell = draft?.shell
  const colors = shell && mode && shellColors(shell, mode)
  // Collapsing pauses the preview without accepting or discarding a draft.
  const customize = <Collapsible ref={target('customize')} open={!!mode} onOpenChange={open => {
    changeMode(open ? dark ? 'dark' : 'light' : undefined)
    if (open) edit(previous => previous ?? { patch: {} })
  }} className="min-w-0">
    <CollapsibleTrigger disabled={saving || !!issue}
      className="group flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-start text-sm font-medium hover:bg-maia-muted focus-visible:outline-current">
      {label('customize')}
      <IconChevronDown aria-hidden className="size-4 shrink-0 motion-safe:transition-transform group-aria-expanded:rotate-180" />
    </CollapsibleTrigger>
    <CollapsibleContent className="min-w-0">
      {/* Keep the editor legible even when a draft makes the workspace text and background identical. */}
      {mode && shell && colors && <div inert={saving || !!issue} style={shellVariables(initialShell, mode).style}
        className="mt-2 grid min-w-0 grid-cols-1 gap-3 rounded-2xl bg-surface p-3 text-content">
        <div className="flex flex-wrap gap-2">
          {schemes.map(id => <ButtonControl key={id} appearance={mode === id ? primary : action}
            label={label(id + 'Preview')} onClick={() => changeMode(id)} />)}
        </div>
        <Sections scope={layer} dark={dark} label={text('settingsTitle')} items={sections.map(tab => ({
          key: tab, name: text(tab), content: <>
            {tab === 'colors' && <>
              <ShellPalettes t={text} value={shell.roles[mode]} onChange={next => {
                for (const role of colorRoles) {
                  if (shell.roles[mode][role] !== next[role]) update(mode + '.roles.' + role, next[role])
                }
              }} />
              <div className="flex flex-wrap items-center gap-2">
                {colorRoles.map(role => <div key={role} className="flex items-center gap-1 text-sm">
                  {text(`role.${role}`)}{resetButton(mode + '.roles.' + role, text(`role.${role}`))}
                </div>)}
              </div>
            </>}
            <Sections scope={layer + '.' + tab} dark={dark} label={text(tab)} items={groupsByTab[tab].map(group => ({
              key: group.label, name: text(`group.${group.label}`),
              content: tab === 'sizes' ? group.sizes.map(key => {
                const label = text(`size.${key}`)
                return row('sizes.' + key, tab + '.' + group.label + '.' + key, label, <PreviewSizeRow t={text} dark={dark} label={label}
                  value={shell.sizes[key]} bounds={sizeBounds(key, shell.sizes)} change={next => update('sizes.' + key, next)} />)
              }) : group.colors.map(key => {
                const name = mode + '.colors.' + key
                const label = text(`color.${key}`)
                return row(name, tab + '.' + group.label + '.' + key, label, <ShellColorRow t={text} label={label} tone={colors[key]} onChange={value => update(name, value)} />)
              }),
            }))} />
          </>,
        }))} />
        <div className="flex flex-wrap justify-end gap-2">
          <ButtonControl label={label('resetAppearance')} appearance={action} disabled={!Object.keys(defaults).length}
            onClick={() => { for (const key of Object.keys(defaults)) update(key, undefined) }} />
          {actions}
        </div>
      </div>}
    </CollapsibleContent>
  </Collapsible>
  const saveCollapsed = !mode && dirty && <div className="flex flex-wrap justify-end gap-2" inert={saving || !!issue}>{actions}</div>
  if (!general) {
    const resolved = resolveShell(snapshot, accent)
    const scheme = dark ? 'dark' : 'light'
    const picker = (id: 'accentColor' | 'linkColor', selected: Tone['palette'], keys: string[]) => {
      const key = label(id)
      const palette = themePalettes.find(name => name === selected)
      const change = (value?: Tone['palette']) => appearance.autosave.edit(Object.fromEntries(keys.map(k => [k, value])))
      const inherited = !keys.some(k => Object.hasOwn(base.values, k))
      const swatch = id === 'linkColor' && selected === 'neutral'
        ? color(shellColors(resolved, scheme).text) : color({ palette: selected, shade: '500' })
      return <div ref={target(id)} className="flex flex-wrap items-center gap-2">
        <span className="me-auto">{key}</span>
        <ColorPicker dark={dark} value={selected} onChange={change} trigger={
          <ButtonControl appearance={action} aria-label={key} className="capitalize"
            label={palette ? colorName(palette) : selected} trailing={<IconChevronDown />}
            leading={<span className="size-3 rounded-sm" style={{ backgroundColor: swatch }} />} />
        } />
        <ButtonControl label={label('reset') + ' · ' + key} iconOnly leading={<IconRestore />} appearance={action}
          disabled={inherited} onClick={() => change()} />
      </div>
    }
    return <>
      {error}
      <div className="grid gap-3 @xl:grid-cols-2" inert={!!mode || dirty || saving || !!issue}>
        {picker('accentColor', resolved.roles[scheme].primary, schemes.map(mode => mode + '.roles.primary'))}
        {picker('linkColor', resolved.linkColor ?? 'blue', ['linkColor'])}
      </div>
      {customize}
      {saveCollapsed}
    </>
  }
  const browser = label('browserDefault')
  return <>
    {error}
    <section className="grid min-w-0 grid-cols-1 gap-3" inert={saving || !!issue}>
      <h2 ref={target('appearance')} className="font-semibold">{label('appearance')}</h2>
      <div ref={target('mode')}><Choice dark={dark} label={text('themeChoice')} items={['browser', 'system', ...schemes]}
        value={values.mode === 'light' || values.mode === 'dark' || values.mode === 'system' ? values.mode : 'browser'}
        display={key => key === 'light' || key === 'dark' ? text(key) : key === 'system' ? text('systemTheme') : browser}
        change={key => update('mode', key === 'browser' ? undefined : key)} /></div>
      {customize}
      <h2 ref={target('languageRegion')} className="font-semibold">{label('languageRegion')}</h2>
      <div ref={target('locale')}><Choice dark={dark} label={text('languageChoice')} items={['browser', 'ru', 'en']}
        value={values.locale === 'ru' || values.locale === 'en' ? values.locale : 'browser'}
        display={key => key === 'ru' || key === 'en'
          ? text(key === 'ru' ? 'russian' : 'english') + ' · ' + calendarFormats[key].example : browser}
        change={key => update('locale', key === 'browser' ? undefined : key)} /></div>
      {saveCollapsed}
    </section>
  </>
}
