import { useState } from 'react'
import { RecordRequestError } from '../records'

// Only reuse the current selection after a transient failure. A refused read
// or a changed schema/ACL invalidates every page, including earlier ones.
export function useViewData<T extends object>({ data, error }: { data?: T; error: unknown }) {
  const [accepted, remember] = useState<T>()
  const transient = error instanceof TypeError || error instanceof DOMException && error.name === 'TimeoutError' ||
    error instanceof RecordRequestError && (error.status >= 500 || error.status === 408 || error.status === 429)
  // A failed retry must never reveal pages invalidated by an earlier denial.
  const current = !error || transient && data === accepted ? data : undefined
  if (current !== accepted) remember(() => current)
  return current
}
