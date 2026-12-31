import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { observeDiagnostics, type DiagnosticEvent } from '../diagnostics'
import { ButtonControl } from '../ui/ActionControls'
import { useOperations } from './Operations'
import { useSubject } from './runtime'
import { explainReason, history, snapshot, type Report } from './diagnostic-snapshot'
import { workspaceStorage } from './workspace-state'

export function useDiagnosticHistory(token: string) {
  const client = useQueryClient()
  // Keep the cache alive while the bell is mounted, even with the inbox closed.
  const subject = useSubject()
  const storage = useMemo(() => workspaceStorage(subject), [subject])
  useQuery<Report[]>({
    queryKey: ['crm', 'diagnostics', subject], queryFn: skipToken, notifyOnChangeProps: [],
    initialData: () => storage.read('diagnostics.v1', history) ?? [],
  })
  useEffect(() => {
    if (!subject || !token) return
    return observeDiagnostics(token, events => {
      const key = ['crm', 'diagnostics', subject]
      const previous = client.getQueryData<Report[]>(key) ?? []
      const seen = new Set(previous.map(item => item.eventId))
      const additions: Report[] = []
      for (const event of events.slice(0, 50)) {
        if (seen.has(event.eventId)) continue
        additions.push(snapshot(event, client, subject))
        seen.add(event.eventId)
      }
      if (!additions.length) return
      const next = [...additions, ...previous].slice(0, 50)
      storage.write('diagnostics.v1', next)
      client.setQueryData(key, next)
    })
  }, [client, storage, subject, token])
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
  const client = useQueryClient()
  const subject = useSubject()
  const report = useMemo(() => {
    if (!event) return
    return client.getQueryData<Report[]>(['crm', 'diagnostics', subject])?.find(item => item.eventId === event.eventId) ??
      snapshot(event, client, subject)
  }, [client, event, subject])
  return report && <Details key={report.eventId} dark={dark} report={report} explained={explained} />
}

function Details({ report, dark, explained }: { report: Report; dark: boolean; explained?: boolean }) {
  const { op, action, i18n } = useOperations(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const reasons = report.reasons.map(({ row, code, params, labels, environment }) => {
    const reason = explainReason({ code, params, environment }, locale, id => i18n._(id))
    const message = [row && op('failureRow') + ' ' + row, labels?.[locale], reason].filter(Boolean).join(' · ')
    return { row, code, params, message }
  })
  const [result, setResult] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(JSON.stringify({ ...report, reasons }, null, 2))
      setResult('copiedReport')
    } catch {
      setResult('copyFailed')
    }
  }
  return <div className="grid min-w-0 gap-1 text-sm whitespace-normal wrap-anywhere">
    {!explained && reasons.map(({ message }, index) => <p key={index}>{message}</p>)}
    {report.truncated && <p>{op('truncated')}{report.additional ? ' · +' + report.additional : ''}</p>}
    <span className="text-muted">{op('eventId')} · {report.eventId}</span>
    <div><ButtonControl appearance={action} label={op('copyReport')} onClick={() => void copy()} /></div>
    {result && <span role="status">{op(result)}</span>}
  </div>
}
