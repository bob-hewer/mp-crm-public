import { replaceEqualDeep } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { editThemeValues, type ThemePatch, type ThemeValues } from '../theme'
import { mergeSettings, type SettingConflict } from './merge-settings'
import { useAutosave } from './useAutosave'

type PersonalDocument = { personal: { revision: number; values: ThemeValues } }
type Failure = { reason: unknown; conflicts?: SettingConflict[]; original?: ThemePatch }
type Edit<S, P> = {
  base?: S
  patch: P
  rebased?: boolean
  failure?: Failure
  refresh?: boolean
  uncertain?: P
}
type Adapter<S, P> = {
  write: (base: S, patch: P) => Promise<S>
  read: () => Promise<S>
  revision?: (snapshot: S) => number
  values?: (snapshot: S, patch: P) => ThemeValues
}

export function usePreferenceAutosave<S extends PersonalDocument, P extends ThemePatch>(
  snapshot: S | undefined, { write, read, revision = data => data.personal.revision, values = data => data.personal.values }: Adapter<S, P>,
) {
  const generation = useRef(0)
  const [draft, setDraft] = useState<Edit<S, P>>()
  const [saved, setSaved] = useState<S>()
  // Keep the acknowledged document until the query observes its revision.
  const data = saved && snapshot && revision(saved) > revision(snapshot) ? saved : snapshot

  async function reconcile(origin: S, reason?: unknown) {
    const active = generation.current
    const latest = await read()
    if (active !== generation.current) return
    setSaved(latest)
    // Input may have changed again while fetching the conflicting document.
    setDraft(current => {
      if (!current) return
      const base = values(origin, current.patch)
      const remote = values(latest, current.patch)
      // A missing response does not mean the write failed. If the latest
      // document already contains the sent patch, a subsequent toggle back
      // to the original value is an edit against that acknowledged patch.
      const sent = current.uncertain && editThemeValues(base, current.uncertain)
      const observed = sent && revision(latest) > revision(origin) &&
        replaceEqualDeep(remote, mergeSettings(base, sent, remote).value) === remote
      const { value, conflicts } = mergeSettings(observed ? sent : base, editThemeValues(base, current.patch), remote)
      const changed = Object.keys(current.patch).filter(key => replaceEqualDeep(remote[key], value[key]) !== remote[key])
      if (!changed.length && !conflicts.length) return
      const patch = Object.fromEntries(changed.map(key => [key, value[key]])) as P
      const original = Object.fromEntries(conflicts.map(({ path: [key] }) => [key, base[key]]))
      const failure = conflicts.length ? { reason, conflicts, original } :
        current.rebased && replaceEqualDeep(origin, latest) === origin ? { reason } : undefined
      return { base: latest, patch, rebased: true, failure }
    })
  }

  // The user can choose a language while the initial theme GET is pending.
  // Wait for its revision, keeping the visible overlay and all changed keys.
  const base = draft?.base ?? data
  const { sending } = useAutosave(draft ?? {}, !!base && !!draft && !draft.failure, async () => {
    if (!draft || !base) return
    const active = generation.current
    try {
      if (draft.refresh) return await reconcile(base)
      let next: S
      try {
        next = await write(base, draft.patch)
      } catch (error) {
        if (active !== generation.current) return
        if (error instanceof Error && 'status' in error && error.status === 409) return await reconcile(base, error)
        throw error
      }
      if (active !== generation.current) return
      setSaved(next)
      setDraft(current => {
        if (!current || current === draft) return
        // Updated keys (including a reset to undefined) survive a late response.
        const patch = { ...current.patch }
        for (const key of Object.keys(draft.patch)) {
          if (patch[key] === draft.patch[key]) delete patch[key]
        }
        if (Object.keys(patch).length) return { base: next, patch }
      })
    } catch (reason) {
      if (active !== generation.current) return
      setDraft(current => current && { ...current, base, failure: { reason },
        uncertain: draft.refresh ? draft.uncertain : draft.patch })
    }
  })
  function edit(patch: P) {
    setDraft(current => {
      const next = { base: data, ...current, patch: { ...current?.patch, ...patch } }
      if (current?.failure?.conflicts && current.base) {
        const remote = values(current.base, next.patch)
        const original = editThemeValues(remote, current.failure.original ?? {})
        const { conflicts } = mergeSettings(original, editThemeValues(remote, next.patch), remote)
        next.failure = conflicts.length ? { ...current.failure, conflicts } : undefined
      }
      return next
    })
  }
  function resolve(patch: ThemePatch) {
    setDraft(current => current && Object.keys(patch).length ? { base: current.base, patch: patch as P } : undefined)
  }
  function retry() {
    setDraft(current => current && { ...current, rebased: false, failure: undefined, refresh: !current.failure?.conflicts })
  }
  function discard() {
    // The account may have changed while an earlier request was in flight.
    generation.current++
    setSaved(undefined)
    setDraft(undefined)
  }
  return { data, edit, draft, pending: !!draft || sending, saved, retry, discard, resolve }
}
