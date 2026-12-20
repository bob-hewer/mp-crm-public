import { createContext, useContext, useMemo } from 'react'
import { highlight } from '../ui/highlight'

export const SettingLocation = createContext<{ hash: string; key: string } | undefined>(undefined)

export function settingHash(key: string) {
  return '#setting-' + key
}

export function useSettingRequest() {
  const location = useContext(SettingLocation)
  const prefix = settingHash('')
  return useMemo(() => location?.hash.startsWith(prefix) ?
    location.hash.slice(prefix.length).split('.') : undefined, [location])
}

// Attach the ref only to the addressed control. A lazy panel can mount after
// routing, and later edits on that panel must not reset the user's scroll.
export function useSettingTarget() {
  const location = useContext(SettingLocation)
  const reveal = useMemo(() => (node: HTMLElement | null) => {
    if (!node) return
    let clear: (() => void) | undefined
    const frame = requestAnimationFrame(() => {
      node.scrollIntoView({ block: 'center', inline: 'nearest' })
      clear = highlight(node)
    })
    return () => {
      cancelAnimationFrame(frame)
      clear?.()
    }
  }, [location])
  return (key: string) => location?.hash === settingHash(key) ? reveal : undefined
}
