import { useRef } from 'react'
import { refreshLiveRecords } from '../record-live'
import { recordRow, RecordRequestError, request } from '../records'

type TaskContext = { object: string; id: string }

// The server replays the original receipt only for an exact match. A lost
// response removes the booking conflict prompt, so ordinary Save must retain
// the user's choice for this revision, but never for a new edit or session.
export function useDraftSave(csrfToken: string, object: string) {
  const pending = useRef<string | undefined>(undefined)
  return async (id: string, revision: number, taskContext: TaskContext | undefined, backlog: boolean) => {
    const path = 'records/' + object + '/drafts/' + id
    const key = JSON.stringify([csrfToken, path, revision, taskContext])
    const bookingBacklog = backlog || pending.current === key || undefined
    pending.current = undefined
    try {
      const saved = recordRow.parse(await request(path + '/save', {
        method: 'POST', csrfToken, body: { revision, taskContext, bookingBacklog },
      }))
      refreshLiveRecords({ object, csrfToken })
      return saved
    } catch (error) {
      const rejected = error instanceof RecordRequestError && error.status < 500 && error.status !== 408
      if (bookingBacklog && !rejected) pending.current = key
      throw error
    }
  }
}
