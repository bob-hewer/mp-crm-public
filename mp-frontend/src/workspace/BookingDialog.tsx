import { hashKey, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query'
import { format, parseISO, setHours } from 'date-fns'
import { useRef, useState } from 'react'
import { z } from 'zod'
import { getRecord, page, recordRow, request, type RecordRow } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { CalendarControl } from '../ui/CalendarControl'
import { temporalIssue } from '../ui/calendar-values'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { instants, reservation } from './calendar-model'
import { useInputLabels } from './input-labels'
import { usePlanningLabels } from './planning-labels'
import { quiet } from './runtime'

type Props = {
  dark: boolean
  csrfToken: string
  day: Date
  resources: RecordRow[]
  bookingId?: string
  close: () => void
  done: (status: 'releaseDone' | 'saved') => void
}
const stamp = (date: Date) => format(date, 'yyyy-MM-dd HH:mm')
const free = z.array(z.object({ start: z.string(), end: z.string() }))

// Explicit retries of the same command reuse its key even after a lost response.
function useBookingWrite({ csrfToken, done }: Props) {
  const prior = useRef<{ key: string; fingerprint: string }>(undefined)
  return useMutation({
    mutationFn: async ({ operation, body }: { operation: 'create' | 'release'; body: object }) => {
      const fingerprint = hashKey([operation, body])
      if (prior.current?.fingerprint !== fingerprint) prior.current = { fingerprint, key: crypto.randomUUID() }
      const result = await request('planning/reservations/' + operation, {
        method: 'POST', csrfToken, body, idempotencyKey: prior.current.key,
      })
      if (operation === 'create') recordRow.parse(result)
      return operation
    },
    onSuccess: operation => done(operation === 'release' ? 'releaseDone' : 'saved'),
  })
}

export function BookingDialog(props: Props) {
  return props.bookingId ? <Release {...props} bookingId={props.bookingId} /> : <Create {...props} />
}

function Release(props: Props & { bookingId: string }) {
  const { bookingId, dark, close } = props
  const { t, problem, primary, input } = usePlanningLabels(dark)
  const write = useBookingWrite(props)
  const booking = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'booking', bookingId],
    queryFn: async ({ signal }) => {
      const row = await getRecord('Booking', bookingId, {}, signal)
      const task = row.relationAccess?.task?.canOpen && typeof row.values.taskId === 'string'
        ? await getRecord('Task', row.values.taskId, {}, signal) : undefined
      return { row, task }
    },
  })
  const data = booking.data
  const error = booking.error ?? write.error
  return <Modal open onClose={() => { if (!write.isPending) close() }} title={t('release')}>
    <div className="grid w-96 max-w-full gap-3 p-4">
      <h2 className="font-semibold">{t('confirmRelease')}</h2>
      {data && <p>{String(data.row.values.name ?? data.row.id)}</p>}
      {data?.task && <p>{t('releaseTask')}</p>}
      {!!error && <Alert dark={dark} tone="error" title={problem(error)} />}
      <ButtonControl label={t('release')} appearance={primary} disabled={!data || write.isPending}
        onClick={() => data && write.mutate({ operation: 'release',
          body: { id: data.row.id, version: data.row.version, taskVersion: data.task?.version } })} />
      <ButtonControl label={t('cancel')} appearance={input} disabled={write.isPending} onClick={close} />
    </div>
  </Modal>
}

function Create(props: Props) {
  const { csrfToken, dark, resources, day, close } = props
  const { t, primary, input, problem } = usePlanningLabels(dark)
  const labels = useInputLabels()
  const [name, setName] = useState('')
  const [units, setUnits] = useState('1')
  const [taskId, setTask] = useState('')
  const [start, setStart] = useState(() => stamp(setHours(day, 9)))
  const [end, setEnd] = useState(() => stamp(setHours(day, 10)))
  const backlog = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'backlog'], initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) => page.parse(await request('planning/backlog', {
      method: 'POST', csrfToken, body: { limit: 200, cursor: pageParam },
    }, signal)),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const tasks = backlog.data?.pages.flatMap(page => page.items) ?? []
  const task = tasks.find(item => item.id === taskId)
  const range = { start: parseISO(start), end: parseISO(end) }
  const seconds = (+range.end - +range.start) / 1000
  const valid = !temporalIssue('datetime', start) && !temporalIssue('datetime', end) &&
    seconds > 0 && seconds <= 366 * 86400 && stamp(range.start) === start && stamp(range.end) === end
  const quantity = Number(units)
  const validUnits = /^[1-9]\d{0,6}$/.test(units) && quantity <= 1000000
  const body = valid && validUnits && resources.length ? {
    ...instants(range), durationSeconds: seconds, requirements: resources.map(row => ({ resourceId: row.id, quantity })),
  } : undefined
  const available = useMutation({
    mutationFn: async (query: object) => free.parse(await request('planning/availability', { method: 'POST', csrfToken, body: query })),
  })
  const checked = !!body && !!available.data && hashKey([available.variables]) === hashKey([body])
  const write = useBookingWrite(props)
  const error = write.error ?? available.error ?? backlog.error
  return <Modal open title={t('booking')} onClose={() => { if (!write.isPending) close() }}>
    <div className="grid w-96 max-w-full gap-2 overflow-auto p-4">
      <h2 className="font-semibold">{t('booking')}</h2>
      <p className="text-sm text-muted">{resources.map(row => String(row.values.name ?? row.id)).join(', ')}</p>
      {!!tasks.length && <CrmField label={t('backlog')} fieldType="enum" dark={dark} widthUnits="full">
        {control => <SelectControl {...control} items={['', ...tasks.map(item => item.id)]} value={taskId} emptyLabel={t('all')}
          itemLabels={Object.fromEntries([['', t('all')], ...tasks.map(item => [item.id, String(item.values.name ?? item.id)])])}
          onValueChange={key => {
            setTask(key ?? '')
            const title = tasks.find(item => item.id === key)?.values.name
            if (typeof title === 'string') setName(title)
          }} />}
      </CrmField>}
      {backlog.hasNextPage && <ButtonControl label={t('loadTasks')} appearance={input} disabled={backlog.isFetching}
        onClick={() => void backlog.fetchNextPage()} />}
      <CrmField label={t('bookingName')} dark={dark} fieldType="short_text" widthUnits="full" required>
        {control => <InputControl {...control} value={name} onValueChange={setName} />}
      </CrmField>
      {(['start', 'end'] as const).map(key => <CrmField label={t(key)} key={key} dark={dark} fieldType="datetime" widthUnits="full"
        issue={!valid && (key === 'end' || !start || temporalIssue('datetime', start)) ? t('range') : undefined}>
        {control => <CalendarControl {...control} kind="datetime" t={labels.t} locale={labels.locale}
          value={key === 'start' ? start : end} onValueChange={key === 'start' ? setStart : setEnd} />}
      </CrmField>)}
      <CrmField label={t('quantity')} dark={dark} fieldType="integer" widthUnits="full"
        issue={validUnits ? undefined : t('quantityRange')}>
        {control => <InputControl {...control} inputMode="numeric" value={units} onValueChange={setUnits} />}
      </CrmField>
      {!!error && <Alert dark={dark} tone="error" title={problem(error)} />}
      {checked && <Alert dark={dark} tone={available.data?.length ? 'success' : 'warning'}
        title={t(available.data?.length ? 'available' : 'noSlot')} />}
      <ButtonControl label={t('check')} appearance={input} disabled={!body || available.isPending || write.isPending}
        onClick={() => body && available.mutate(body)} />
      <ButtonControl label={t('reserve')} appearance={primary}
        disabled={!name.trim() || !checked || !available.data?.length || !!taskId && !task || write.isPending}
        onClick={() => write.mutate({ operation: 'create', body: reservation(name, range, resources, quantity, task) })} />
      <ButtonControl label={t('cancel')} appearance={input} disabled={write.isPending} onClick={close} />
    </div>
  </Modal>
}
