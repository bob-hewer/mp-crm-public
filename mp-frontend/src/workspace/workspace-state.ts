import { createContext, useCallback, useContext, useLayoutEffect, useState, type Dispatch, type SetStateAction } from 'react'
import type { z } from 'zod'

// Keep navigation local to one browser tab. Only store UI selections here,
// never record contents, drafts, credentials or authorization decisions.
export function workspaceStorage(subject?: string) {
  const prefix = 'mp-crm.workspace.v1.' + subject + '.'
  const fallback = new Map<string, unknown>()
  return {
    read<T>(key: string, model: z.ZodType<T>): T | undefined {
      if (!subject) return
      try {
        if (fallback.has(key)) return model.safeParse(fallback.get(key)).data
        const raw = sessionStorage.getItem(prefix + key)
        if (raw === null) return
        const value: unknown = JSON.parse(raw)
        return model.safeParse(value).data
      } catch { return }
    },
    write(key: string, value: unknown) {
      if (!subject) return
      try {
        if (value === undefined) sessionStorage.removeItem(prefix + key)
        else sessionStorage.setItem(prefix + key, JSON.stringify(value))
        fallback.delete(key)
      } catch {
        // A disabled or full store should not interrupt section switching.
        fallback.set(key, value)
      }
    },
  }
}

export const WorkspaceStorageContext = createContext(workspaceStorage())
export function useWorkspaceStorage() { return useContext(WorkspaceStorageContext) }

// Initialize synchronously, including when a mounted component changes scope.
// Only an explicit selection replaces the default supplied by the server.
export function useWorkspaceState<T>(key: string, model: z.ZodType<T>, initial: T | (() => T)):
  [T, Dispatch<SetStateAction<T>>] {
  const storage = useWorkspaceStorage()
  function read() {
    const saved = storage.read(key, model)
    const value = saved !== undefined ? saved : typeof initial === 'function' ? (initial as () => T)() : initial
    return { storage, key, value, changed: false }
  }
  const [state, set] = useState(read)
  const current = state.key === key && state.storage === storage ? state : read()
  if (state !== current) set(current)
  const update = useCallback<Dispatch<SetStateAction<T>>>(next => {
    set(previous => {
      if (previous.key !== key || previous.storage !== storage) return previous
      const value = typeof next === 'function' ? (next as (value: T) => T)(previous.value) : next
      return Object.is(previous.value, value) ? previous : { ...previous, value, changed: true }
    })
  }, [key, storage])
  useLayoutEffect(() => {
    if (current.changed) storage.write(key, current.value)
  }, [current, storage, key])
  return [current.value, update]
}
