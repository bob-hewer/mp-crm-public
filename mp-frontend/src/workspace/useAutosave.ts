import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'

// A snapshot is immutable and stable between edits. While sending one, keep
// accepting input. Only the last complete snapshot needs another request.
export function useAutosave<T extends object>(snapshot: T, enabled: boolean, send: () => Promise<unknown> | void) {
  const latest = useRef(snapshot)
  const attempted = useRef<T | undefined>(undefined)
  const [sending, setSending] = useState(false)
  useLayoutEffect(() => { latest.current = snapshot }, [snapshot])
  const submit = useEffectEvent(send)
  useEffect(() => {
    if (!enabled || sending || attempted.current === snapshot) return
    attempted.current = snapshot
    const request = submit()
    if (!request) return
    setSending(true)
    // The mutation owns its error and retry UI. Always release the queue.
    const finish = () => setSending(false)
    void request.then(finish, finish)
  }, [enabled, sending, snapshot])
  return { sending, attempted, isCurrent: () => latest.current === attempted.current }
}
