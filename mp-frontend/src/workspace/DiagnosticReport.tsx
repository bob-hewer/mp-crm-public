import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { observeDiagnostics, type DiagnosticEvent } from '../diagnostics'
import { ButtonControl } from '../ui/ActionControls'
import { describeIssue, feedbackLabels, messages } from '../ui/feedback/messages'
import { useOperations } from './Operations'
import { useSubject } from './runtime'

const outcomes = new Set([
  'min_length', 'max_length', 'min_items', 'max_items', 'min', 'max', 'currency', 'precision',
  'denied', 'conflict', 'unknown', 'failed', 'invalid', 'unavailable', 'httpBatchChanged', 'httpRecordTooLarge',
  'httpRejected', 'httpUnknown', 'skipped', 'handler_failed', 'permanent_failure', 'retry_exhausted', 'repair_pending', 'lease_expired',
])

// History and clipboard have no ongoing record grant. Retain public codes,
// positions and correlation IDs only, never a field path, authored text or input.
function safeReport(event: DiagnosticEvent) {
  return {
    eventId: event.eventId, truncated: event.truncated, additional: event.additional,
    reasons: event.reasons.map(({ code, row }) => ({
      row, code: outcomes.has(code) || Object.hasOwn(messages.en, code) ? code : 'invalid_value',
    })),
  }
}
type Report = ReturnType<typeof safeReport>

export function useDiagnosticHistory(token: string) {
  const client = useQueryClient()
  // Keep the cache alive while the bell is mounted, even with the inbox closed.
  const subject = useSubject()
  useQuery<Report[]>({ queryKey: ['crm', 'diagnostics', subject], queryFn: skipToken, notifyOnChangeProps: [] })
  useEffect(() => {
    if (!subject || !token) return
    return observeDiagnostics(token, event => {
      client.setQueryData<Report[]>(['crm', 'diagnostics', subject], (previous = []) =>
        previous.some(item => item.eventId === event.eventId) ? previous : [safeReport(event), ...previous.slice(0, 49)])
    })
  }, [client, subject, token])
}

export function DiagnosticHistory({ dark }: { dark: boolean }) {
  const { op } = useOperations(dark)
  const subject = useSubject()
  const { data } = useQuery<Report[]>({ queryKey: ['crm', 'diagnostics', subject], queryFn: skipToken })
  if (!data?.length) return null
  return <section className="grid gap-2 pb-3">
    <h3 className="font-semibold">{op('diagnosticHistory')}</h3>
    {data.map(report => <Details key={report.eventId} dark={dark} report={report} />)}
  </section>
}

export function DiagnosticReport({ event, dark, explained }: { event?: DiagnosticEvent; dark: boolean; explained?: boolean }) {
  return event && <Details key={event.eventId} dark={dark} report={safeReport(event)} explained={explained} />
}

function Details({ report, dark, explained }: { report: Report; dark: boolean; explained?: boolean }) {
  const { op, action, i18n } = useOperations(dark)
  const feedback = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const [result, setResult] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2))
      setResult('copiedReport')
    } catch {
      setResult('copyFailed')
    }
  }
  return <div className="grid min-w-0 gap-1 text-sm whitespace-normal wrap-anywhere">
    {!explained && report.reasons.map(({ row, code }, index) => <p key={index}>
      {row && <>{op('failureRow')} {row} · </>}
      {outcomes.has(code) ? op('reason.' + code) : describeIssue({ code }, feedback)}
    </p>)}
    {report.truncated && <p>{op('truncated')}{report.additional ? ' · +' + report.additional : ''}</p>}
    <span className="text-muted">{op('eventId')} · {report.eventId}</span>
    <div><ButtonControl appearance={action} label={op('copyReport')} onClick={() => void copy()} /></div>
    {result && <span role="status">{op(result)}</span>}
  </div>
}
