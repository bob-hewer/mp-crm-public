import { applyTranslations } from './i18n'
import { replaceEqualDeep } from '@tanstack/react-query'
import { useLingui } from '@lingui/react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { editThemeValues, readTheme, saveTheme, themeFormat, ThemeRequestError, type ThemeEdit, type ThemePatch, type ThemeSnapshot, type ThemeValues } from './theme'
import { useDraftGuard } from './unsaved'
import { mergeSettings, type SettingConflict } from './workspace/merge-settings'
import { usePreferenceAutosave } from './workspace/usePreferenceAutosave'
import type { InterfaceLocale, InterfaceMode } from './ui/InterfaceSettings'
import type { ShellSettingsValue } from './ui/shell/shell-theme'

type Choice = { locale?: InterfaceLocale; mode?: InterfaceMode }
type Session = { subjectId: string; csrfToken: string }
const browserKey = 'mpcrm.appearance'
const pendingKey = 'mpcrm.appearance.pending'

// Read only the two public preferences. Never copy other account settings to browser storage.
function choices(values: ThemeValues): Choice {
  const { mode, locale } = values
  const result: Choice = {}
  if (mode === 'light' || mode === 'dark' || mode === 'system') result.mode = mode
  if (locale === 'en' || locale === 'ru') result.locale = locale
  return result
}

function load(key: string) {
  try {
    const storage = key === pendingKey ? sessionStorage : localStorage
    return choices(JSON.parse(storage.getItem(key) ?? '{}'))
  } catch {
    return {}
  }
}

function store(key: string, value: Choice) {
  try {
    const storage = key === pendingKey ? sessionStorage : localStorage
    if (Object.keys(value).length) storage.setItem(key, JSON.stringify(value))
    else storage.removeItem(key)
  } catch {
    // When storage is unavailable the current page can still change its appearance.
  }
}

type Preview = { shell: ShellSettingsValue; dark: boolean; setWidth: (width: number) => void }

export class ThemeReview extends ThemeRequestError {
  constructor(readonly current: ThemeSnapshot, readonly conflicts: SettingConflict[], readonly patch: ThemePatch) { super(409) }
}

async function accountChoices(csrfToken: string, edit: ThemeEdit, cancelled: () => boolean, reconcile: boolean) {
  let current = !edit.base || edit.refresh ? await readTheme() : edit.base
  const values = (data: ThemeSnapshot) => edit.layer === 'shared' ? data.theme.values : data.personal.values
  let original = values(edit.base ?? current)
  let next = editThemeValues(original, edit.patch)
  while (!cancelled()) {
    if (current.theme.formatVersion !== themeFormat) throw new Error('Unsupported theme format')
    if (edit.layer === 'shared' && !current.canManage) throw new ThemeRequestError(403)
    const remote = values(current)
    const merged = mergeSettings(original, next, remote)
    if (merged.conflicts.length) {
      const patch = Object.fromEntries(Object.keys(edit.patch).map(key => [key, merged.value[key]]))
      throw new ThemeReview(current, merged.conflicts, patch)
    }
    if (replaceEqualDeep(remote, merged.value) === remote) return current
    try {
      const result = await saveTheme(current, edit.layer, merged.value, csrfToken)
      if (result.theme.formatVersion !== themeFormat) throw new Error('Unsupported theme format')
      return result
    } catch (error) {
      // Automatic edits have their own queue, which must also merge input
      // typed after dispatch. Only explicit appearance edits retry here.
      if (!reconcile || !(error instanceof ThemeRequestError && error.status === 409) || cancelled()) throw error
      const latest = await readTheme()
      if (latest.theme.revision === current.theme.revision &&
        (edit.layer === 'shared' || latest.personal.revision === current.personal.revision)) throw error
      current = latest
      original = remote
      next = merged.value
    }
  }
}

type ThemeOperation = 'explicit' | 'autosave' | 'refresh'

export function useEntryPreferences(session?: Session, preview = false, publicMessages?: ThemeSnapshot['messageOverrides']) {
  const { i18n } = useLingui()
  const key = preview ? browserKey + '.preview' : browserKey
  const [local, setLocal] = useState(() => load(key))
  const [loaded, setLoaded] = useState<{ subjectId: string; csrfToken: string; snapshot: ThemeSnapshot }>()
  const [issue, setIssue] = useState<{ edit: ThemeEdit; error: unknown }>()
  const [saving, setSaving] = useState(false)
  const [shellPreview, setPreview] = useState<Preview>()
  const [media] = useState(() => window.matchMedia('(prefers-color-scheme: dark)'))
  const [systemDark, setSystemDark] = useState(media.matches)
  const [initialLocale] = useState<InterfaceLocale>(i18n.locale === 'ru' ? 'ru' : 'en')
  const pending = useRef<Choice | null>(null)
  const signingIn = useRef(false)
  const updateAccount = useRef<(edit: ThemeEdit, operation?: ThemeOperation) => Promise<ThemeSnapshot | undefined>>(undefined)
  const { subjectId, csrfToken } = session ?? {}
  // A session can change before effects discard the previous account's catalog.
  const confirmed = loaded && loaded.subjectId === subjectId && loaded.csrfToken === csrfToken ? loaded.snapshot : undefined
  async function save(patch: ThemePatch, base?: ThemeSnapshot) {
    const result = await updateAccount.current?.({ layer: 'personal', base, patch }, 'autosave')
    if (!result) throw new ThemeRequestError(401)
    return result
  }
  const autosave = usePreferenceAutosave<ThemeSnapshot, ThemePatch>(confirmed, {
    write: (base, patch) => save(patch, base),
    read: () => save({}),
  })
  useDraftGuard(autosave.pending)
  const patch = autosave.draft?.patch
  const snapshot = useMemo(() => !confirmed || !patch ? confirmed : {
    ...confirmed, personal: { ...confirmed.personal, values: editThemeValues(confirmed.personal.values, patch) },
  }, [confirmed, patch])
  const overrides = choices(snapshot?.personal.values ?? editThemeValues({}, patch ?? {}))
  const enhancedFocus = !!subjectId && snapshot?.personal.values.enhancedFocus === true
  // Portalled controls need the same keyboard indicator as the workspace.
  useLayoutEffect(() => {
    if (preview || !enhancedFocus) return
    const root = document.documentElement
    root.toggleAttribute('data-enhanced-focus', true)
    return () => root.removeAttribute('data-enhanced-focus')
  }, [enhancedFocus, preview])
  const account = { ...choices(snapshot?.theme.values ?? {}), ...overrides }
  const mode = account.mode ?? local.mode ?? 'system'
  const locale = account.locale ?? local.locale ?? initialLocale

  useEffect(() => {
    const update = () => setSystemDark(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [media])
  useLayoutEffect(() => {
    if (i18n.locale !== locale) i18n.activate(locale)
    if (preview) return
    applyTranslations(i18n, subjectId ? snapshot?.messageOverrides : publicMessages)
    document.documentElement.lang = locale
    document.title = i18n._('app.name')
  }, [locale, i18n, preview, subjectId, snapshot?.messageOverrides, publicMessages])

  useEffect(() => {
    autosave.discard()
    setLoaded(undefined)
    setIssue(undefined)
    setSaving(false)
    setPreview(undefined)
    if (!subjectId || !csrfToken || preview) return
    // Transfer changes after either sign-in flow confirms a session.
    // Merely opening an existing session is read-only.
    const changes = signingIn.current ? pending.current ?? load(pendingKey) : {}
    signingIn.current = false
    pending.current = null
    store(pendingKey, {})
    let cancelled = false
    // Initial reads and explicit appearance saves share the same transport
    // queue as automatic edits. Ignore responses for a replaced session.
    let queued = Promise.resolve()
    let latest = 0
    function update(edit: ThemeEdit, operation: ThemeOperation = 'explicit') {
      const current = operation === 'refresh' ? undefined : ++latest
      if (current) setSaving(true)
      function feedback(error?: unknown) {
        if (operation === 'autosave') return
        // A passive read cannot resolve a rejected explicit edit.
        setIssue(previous => operation === 'refresh' && previous && Object.keys(previous.edit.patch).length
          ? previous : error ? { edit, error } : undefined)
      }
      const request = queued.then(async () => {
        if (cancelled || !subjectId || !csrfToken) return
        const value = await accountChoices(csrfToken, edit, () => cancelled, operation === 'explicit')
        if (cancelled || !value) return
        setLoaded({ subjectId, csrfToken, snapshot: value })
        feedback()
        return value
      }).catch((error: unknown) => {
        if (operation === 'autosave' && !cancelled) throw error
        if (!cancelled) feedback(error)
        return undefined
      }).finally(() => {
        if (!cancelled && current === latest) setSaving(false)
      })
      queued = request.then(() => undefined, () => undefined)
      return request
    }
    void update({ layer: 'personal', patch: changes })
    updateAccount.current = update
    return () => { cancelled = true; updateAccount.current = undefined }
  }, [subjectId, csrfToken, preview])

  function change(patch: Choice) {
    if (subjectId && !preview) {
      autosave.edit(patch)
      return
    }
    const next = { ...local, ...patch }
    store(key, next)
    setLocal(next)
    if (!preview) {
      pending.current = { ...(pending.current ?? load(pendingKey)), ...patch }
      store(pendingKey, pending.current)
    }
  }

  // Menu edits are possible before the first theme revision is available.
  // Surface a failed initial read through the same feedback and navigation
  // guard as a failed write. A retry must read before publishing the draft.
  const unavailable = !confirmed && issue && autosave.draft
  const status = unavailable && !saving ? {
    ...autosave,
    draft: { ...unavailable, failure: { reason: issue.error } },
    retry: () => { void updateAccount.current?.(issue.edit) },
  } : autosave

  return {
    admin: snapshot?.canManage ?? false, locale, mode, failed: Boolean(issue),
    dark: shellPreview?.dark ?? (mode === 'system' ? systemDark : mode === 'dark'),
    enhancedFocus, overrides, snapshot, issue: unavailable ? undefined : issue, autosave: status, saving, preview: shellPreview, setPreview,
    refresh: () => updateAccount.current?.({ layer: 'personal', patch: {} }, 'refresh'),
    dismissIssue: () => setIssue(undefined),
    apply: async (edit: ThemeEdit) => !!await updateAccount.current?.(edit),
    reset: (name?: keyof Choice) => change(name ? { [name]: undefined } : { mode: undefined, locale: undefined }),
    signedIn: () => { signingIn.current = true },
    onModeChange: (mode: InterfaceMode) => change({ mode }),
    onLocaleChange: (locale: InterfaceLocale) => change({ locale }),
  }
}
