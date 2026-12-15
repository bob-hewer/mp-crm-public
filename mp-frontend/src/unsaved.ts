import { useEffect } from 'react'

// An explicit update request still goes through the browser's normal
// navigation guard. A cancelled reload leaves the editor mounted.
export function useDraftGuard(active: boolean) {
  useEffect(() => {
    if (!active) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [active])
}
