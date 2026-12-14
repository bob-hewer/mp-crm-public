import { useLingui } from '@lingui/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { editThemeValues, readTheme, saveTheme, themeFormat, type ThemeValues } from './theme'
import type { InterfaceLocale, InterfaceMode } from './ui/InterfaceSettings'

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

async function accountChoices(csrfToken: string, changes: Choice, cancelled: () => boolean) {
  const current = await readTheme()
  if (cancelled()) return
  if (current.theme.formatVersion !== themeFormat) throw new Error('Unsupported theme format')
  const { personal, theme } = current
  if (Object.entries(changes).some(([key, value]) => personal.values[key] !== value)) {
    const next = editThemeValues(personal.values, changes)
    await saveTheme(current, 'personal', next, csrfToken)
  }
  return { choices: { ...choices(theme.values), ...choices(personal.values), ...changes }, admin: current.canManage }
}

export function useEntryPreferences(session?: Session, preview = false) {
  const { i18n } = useLingui()
  const key = preview ? browserKey + '.preview' : browserKey
  const [local, setLocal] = useState(() => load(key))
  const [account, setAccount] = useState<Choice>({})
  const [admin, setAdmin] = useState(false)
  const [failed, setFailed] = useState(false)
  const [media] = useState(() => window.matchMedia('(prefers-color-scheme: dark)'))
  const [systemDark, setSystemDark] = useState(media.matches)
  const [initialLocale] = useState<InterfaceLocale>(i18n.locale === 'ru' ? 'ru' : 'en')
  const pending = useRef<Choice | null>(null)
  const signingIn = useRef(false)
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
    setAdmin(false)
    setFailed(false)
    if (!subjectId || !csrfToken || preview) return
    // A registration has no session. Only a confirmed, explicit sign-in can
    // transfer this tab's changes. Opening an existing session is read-only.
    const changes = signingIn.current ? pending.current ?? load(pendingKey) : {}
    signingIn.current = false
    pending.current = null
    store(pendingKey, {})
    let cancelled = false
    void accountChoices(csrfToken, changes, () => cancelled).then(value => {
      if (!cancelled && value) {
        setAccount(value.choices)
        setAdmin(value.admin)
      }
    }).catch(() => {
      if (!cancelled) setFailed(true)
    })
    return () => { cancelled = true }
  }, [subjectId, csrfToken, preview])

  function change(patch: Choice) {
    const next = { ...local, ...patch }
    store(key, next)
    setLocal(next)
    if (!preview) {
      pending.current = { ...(pending.current ?? load(pendingKey)), ...patch }
      store(pendingKey, pending.current)
    }
  }

  return {
    admin, locale, mode, dark: mode === 'system' ? systemDark : mode === 'dark', failed,
    signedIn: () => { signingIn.current = true },
    onModeChange: (mode: InterfaceMode) => change({ mode }),
    onLocaleChange: (locale: InterfaceLocale) => change({ locale }),
  }
}
