import { useLingui } from '@lingui/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { editThemeValues, readTheme, saveTheme, themeFormat, ThemeRequestError, type ThemeEdit, type ThemeSnapshot, type ThemeValues } from './theme'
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

async function accountChoices(csrfToken: string, edit: ThemeEdit, cancelled: () => boolean) {
  const current = edit.base ?? await readTheme()
  if (cancelled()) return
  if (current.theme.formatVersion !== themeFormat) throw new Error('Unsupported theme format')
  if (edit.layer === 'shared' && !current.canManage) throw new ThemeRequestError(403)
  const { values } = edit.layer === 'shared' ? current.theme : current.personal
  const changed = Object.entries(edit.patch).some(([key, value]) => values[key] !== value)
  const snapshot = changed
    ? await saveTheme(current, edit.layer, editThemeValues(values, edit.patch), csrfToken)
    : current
  if (snapshot.theme.formatVersion !== themeFormat) throw new Error('Unsupported theme format')
  const overrides = choices(snapshot.personal.values)
  return { choices: { ...choices(snapshot.theme.values), ...overrides }, overrides, snapshot }
}

export function useEntryPreferences(session?: Session, preview = false) {
  const { i18n } = useLingui()
  const key = preview ? browserKey + '.preview' : browserKey
  const [local, setLocal] = useState(() => load(key))
  const [account, setAccount] = useState<Choice>({})
  const [overrides, setOverrides] = useState<Choice>({})
  const [snapshot, setSnapshot] = useState<ThemeSnapshot>()
  const [issue, setIssue] = useState<{ edit: ThemeEdit; error: unknown }>()
  const [saving, setSaving] = useState(false)
  const [shellPreview, setPreview] = useState<Preview>()
  const [media] = useState(() => window.matchMedia('(prefers-color-scheme: dark)'))
  const [systemDark, setSystemDark] = useState(media.matches)
  const [initialLocale] = useState<InterfaceLocale>(i18n.locale === 'ru' ? 'ru' : 'en')
  const pending = useRef<Choice | null>(null)
  const signingIn = useRef(false)
  const updateAccount = useRef<(edit: ThemeEdit) => Promise<boolean>>(undefined)
  const { subjectId, csrfToken } = session ?? {}
  const mode = account.mode ?? local.mode ?? 'system'
  const locale = account.locale ?? local.locale ?? initialLocale

  useEffect(() => {
    const update = () => setSystemDark(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [media])
  useLayoutEffect(() => {
    if (i18n.locale !== locale) i18n.activate(locale)
    if (!preview) document.documentElement.lang = locale
  }, [locale, i18n, preview])

  useEffect(() => {
    setAccount({})
    setOverrides({})
    setSnapshot(undefined)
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
    // Serialize edits made in the account menu so each write observes the
    // revision from the previous one. Discard results from a replaced session.
    let queued = Promise.resolve()
    let latest = 0
    function update(edit: ThemeEdit) {
      const current = ++latest
      setSaving(true)
      const request = queued.then(async () => {
        if (cancelled || !csrfToken) return false
        const value = await accountChoices(csrfToken, edit, () => cancelled)
        if (cancelled || !value) return false
        setSnapshot(value.snapshot)
        if (current === latest) {
          setAccount(value.choices)
          setOverrides(value.overrides)
          setIssue(undefined)
        }
        return true
      }).catch((error: unknown) => {
        if (!cancelled) setIssue({ edit, error })
        return false
      }).finally(() => {
        if (!cancelled && current === latest) setSaving(false)
      })
      queued = request.then(() => undefined)
      return request
    }
    void update({ layer: 'personal', patch: changes })
    updateAccount.current = update
    return () => { cancelled = true; updateAccount.current = undefined }
  }, [subjectId, csrfToken, preview])

  function change(patch: Choice) {
    if (subjectId && !preview) {
      setAccount(previous => ({ ...previous, ...patch }))
      void updateAccount.current?.({ layer: 'personal', patch })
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

  return {
    admin: snapshot?.canManage ?? false, locale, mode, failed: Boolean(issue),
    dark: shellPreview?.dark ?? (mode === 'system' ? systemDark : mode === 'dark'),
    overrides, snapshot, issue, saving, preview: shellPreview, setPreview,
    refresh: () => updateAccount.current?.({ layer: 'personal', patch: {} }),
    apply: (edit: ThemeEdit) => updateAccount.current?.(edit) ?? Promise.resolve(false),
    reset: (name?: keyof Choice) => change(name ? { [name]: undefined } : { mode: undefined, locale: undefined }),
    signedIn: () => { signingIn.current = true },
    onModeChange: (mode: InterfaceMode) => change({ mode }),
    onLocaleChange: (locale: InterfaceLocale) => change({ locale }),
  }
}
