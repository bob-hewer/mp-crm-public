import { useLayoutEffect, useState, type ReactNode } from 'react'
import { useLiveRecords, type LiveQuery, type LiveRecordsOptions } from '../record-live'
import type { RecordRow } from '../records'
import { RecordFields } from './field-edit'

type Props = Pick<LiveRecordsOptions, 'object' | 'csrfToken' | 'onReset'> & {
  id: string
  query: Pick<LiveQuery, 'fields' | 'relatedFields' | 'includeAvatar' | 'includeCover'>
  error: string
  conflict: string
  children: (row: RecordRow) => ReactNode
}

// Do not mount an editor until the authorized projection has arrived. Loss
// of access disposes the queue. A temporary transport interruption keeps
// the editor mounted and blocks new writes until a fresh snapshot arrives.
export function LiveRecordFields({ object, id, csrfToken, query, onReset, error, conflict, children }: Props) {
  const { rows, status } = useLiveRecords({ object, id, csrfToken, query, onReset })
  const [last, remember] = useState<RecordRow>()
  const paused = status === 'reconnecting'
  const row = paused ? last : rows[0]
  useLayoutEffect(() => { remember(row) }, [row])
  if (!row) return null
  return (
    <RecordFields object={object} csrfToken={csrfToken} snapshot={row} paused={paused} error={error} conflict={conflict}>
      {children}
    </RecordFields>
  )
}
