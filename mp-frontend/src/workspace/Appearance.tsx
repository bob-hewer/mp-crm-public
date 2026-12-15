import { Tabs } from '@base-ui/react/tabs'
import { setupI18n } from '@lingui/core'
import { IconRestore } from '@tabler/icons-react'
import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import en from '../../resources/i18n/en/shell-settings.json'
import ru from '../../resources/i18n/ru/shell-settings.json'
import type { useEntryPreferences } from '../entry-preferences'
import { editThemeValues, ThemeRequestError, type ThemePatch } from '../theme'
import { useDraftGuard } from '../unsaved'
import { ButtonControl } from '../ui/ActionControls'
import { PreviewSizeRow } from '../ui/FloatingPreviewPanel'
import { InterfaceSettings } from '../ui/InterfaceSettings'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { Alert } from '../ui/feedback/Feedback'
import type { Tone } from '../ui/order-theme'
import { primitiveMessages } from '../ui/primitive-preview'
import { ShellColorRow, ShellPalettes } from '../ui/shell/ShellPalettes'
import { colorRoles, groupsByTab, initialShell, shellColors, shellVariables, sizeBounds } from '../ui/shell/shell-theme'
import { useBuilderLabels } from './BuilderFields'
import { resetShell, resolveShell, schemes } from './appearance-model'

const messages = { en: { ...primitiveMessages.en, ...en }, ru: { ...primitiveMessages.ru, ...ru satisfies typeof en } }
const sections = ['sizes', 'colors'] as const
type Props = { general: boolean; appearance: ReturnType<typeof useEntryPreferences>; accent?: Tone['palette'] }

function Sections({ scope, dark, label, items }: { scope: string; dark: boolean; label: string; items: { key: string; name: string; content: ReactNode }[] }) {
  const [saved, select] = useWorkspaceState('settings.appearance.' + scope, z.string(), items[0].key)
  const selected = items.some(item => item.key === saved) ? saved : items[0].key
  return <Tabs.Root value={selected} onValueChange={select} className="grid min-w-0 gap-2">
    <ViewTabList dark={dark} label={label} variant="pill" tone="neutral">
      {items.map(({ key, name }) => <ViewTab key={key} value={key} name={name} active={selected === key} />)}
    </ViewTabList>
    {items.map(({ key, content }) => <Tabs.Panel key={key} value={key} className="grid min-w-0 gap-2">
      {content}
    </Tabs.Panel>)}
  </Tabs.Root>
}

export function Appearance({ general, appearance, accent }: Props) {
  const { snapshot, issue, saving, apply, setPreview, dark, locale } = appearance
  const { i18n, action, primary, t } = useBuilderLabels(dark)
  const labels = useMemo(() => setupI18n({ locale, messages }), [locale])
  const text = (key: keyof typeof messages.en) => labels._(key)
  const label = (id: string) => i18n._('settings.' + id)
  const [patch, edit] = useState<ThemePatch>()
  useDraftGuard(!!patch && Object.keys(patch).length > 0)
  const [mode, changeMode] = useState<typeof schemes[number]>(dark ? 'dark' : 'light')
  const layer = general ? 'shared' : 'personal'
  const draft = useMemo(() => {
    if (!snapshot || !patch || general && !snapshot.canManage) return
    // The common preview must not inherit the administrator's personal values.
    const base = general ? snapshot.theme : snapshot.personal
    const values = editThemeValues(base.values, patch)
    const proposed = general ? { ...snapshot, theme: { ...snapshot.theme, values }, personal: { revision: 0, values: {} } }
      : { ...snapshot, personal: { ...base, values } }
    return { base: base.values, values, shell: resolveShell(proposed, accent) }
  }, [snapshot, patch, general, accent])

  useLayoutEffect(() => {
    if (!draft) return
    setPreview({
      dark: mode === 'dark', shell: draft.shell,
      setWidth: width => {
        if (!saving && !issue) edit(current => current && { ...current, 'sizes.menu': Math.round(width) })
      },
    })
    return () => setPreview(undefined)
  }, [draft, setPreview, mode, saving, issue])

  async function recover(reapply: boolean) {
    if (!issue) return
    const saved = await apply(reapply ? { ...issue.edit, base: undefined } : { layer: 'personal', patch: {} })
    if (saved && issue.edit.patch === patch) edit(undefined)
  }
  const conflict = issue?.error instanceof ThemeRequestError && issue.error.status === 409
  const error = issue && <div className="flex flex-wrap gap-2">
    <div className="w-full"><Alert dark={dark} tone="error" title={label(conflict ? 'themeConflict' : 'themeFailed')} /></div>
    <ButtonControl label={label('discard')} appearance={action} disabled={saving} onClick={() => void recover(false)} />
    {!!Object.keys(issue.edit.patch).length && <ButtonControl label={label('retry')} appearance={action}
      disabled={saving} onClick={() => void recover(true)} />}
  </div>
  if (!snapshot || general && !snapshot.canManage) return error ?? null
  if (!draft || !patch) return <>
    {error}
    <ButtonControl label={label('customize')} appearance={action} className="justify-self-start" disabled={saving || !!issue}
      onClick={() => { changeMode(dark ? 'dark' : 'light'); edit({}) }} />
  </>

  const { shell, values } = draft
  const colors = shellColors(shell, mode)
  function update(key: string, value: ThemePatch[string]) {
    edit(current => {
      if (!current) return
      const next = { ...current, [key]: value }
      if (value === draft?.base[key]) delete next[key]
      return next
    })
  }
  function resetButton(key: string, title: string) {
    return <ButtonControl key={key} appearance={action} label={label('reset') + ' · ' + title}
      iconOnly leading={<IconRestore />} disabled={!Object.hasOwn(values, key)} onClick={() => update(key, undefined)} />
  }
  function row(key: string, title: string, content: ReactNode) {
    return <div key={key} className="flex items-center gap-1">
      <div className="min-w-0 flex-1">{content}</div>
      {resetButton(key, title)}
    </div>
  }
  const defaults = resetShell(values)
  const commonMode = values.mode === 'light' || values.mode === 'dark' ? values.mode : 'system'
  // Keep the editor legible even when the draft uses identical foreground and background colors.
  return <section style={shellVariables(initialShell, mode).style}
    className="grid min-w-0 gap-3 rounded-lg bg-surface p-3 text-content">
    <h2 className="font-semibold">{label(general ? 'shared' : 'personal')} · {text('settingsTitle')}</h2>
    {error}
    <div inert={saving || !!issue} className="grid min-w-0 gap-3">
      {general && <>
        <p className="text-sm text-muted">{label('defaults')}</p>
        <InterfaceSettings dark={dark} mode={commonMode} locale={values.locale === 'ru' ? 'ru' : values.locale === 'en' ? 'en' : locale}
          onModeChange={next => update('mode', next)} onLocaleChange={next => update('locale', next)}
          renderReset={resetButton} />
      </>}
      <p className="text-sm text-muted">{label('themePreview')}</p>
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
              return row('sizes.' + key, label, <PreviewSizeRow t={text} dark={dark} label={label}
                value={shell.sizes[key]} bounds={sizeBounds(key, shell.sizes)} change={next => update('sizes.' + key, next)} />)
            }) : group.colors.map(key => {
              const name = mode + '.colors.' + key
              const label = text(`color.${key}`)
              return row(name, label, <ShellColorRow t={text} label={label} tone={colors[key]} onChange={value => update(name, value)} />)
            }),
          }))} />
        </>,
      }))} />
      <div className="flex flex-wrap justify-end gap-2">
        <ButtonControl label={label('resetAppearance')} appearance={action} disabled={!Object.keys(defaults).length}
          onClick={() => { for (const key of Object.keys(defaults)) update(key, undefined) }} />
        <ButtonControl label={t('cancel')} appearance={action} onClick={() => edit(undefined)} />
        <ButtonControl label={label('saveAppearance')} appearance={primary} disabled={!Object.keys(patch).length}
          onClick={async () => { if (await apply({ base: snapshot, layer, patch })) edit(undefined) }} />
      </div>
    </div>
  </section>
}
