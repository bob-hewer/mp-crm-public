import { IconCalendarTime, IconChevronLeft, IconChevronRight } from '@tabler/icons-react'
import { hashKey, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { RecordRequestError, recordRow, request, type RecordRow } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import type { CardCommandSlot } from '../ui/card/CardCommandRow'
import { CalendarControl } from '../ui/CalendarControl'
import { CrmField } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { RecordList } from '../ui/records/RecordList'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useBookingAccess } from './useBookingAccess'
import { BookingDialog } from './BookingDialog'
import { Lifecycle } from './Trash'
import { relatedRows } from './booking-model'
import { resourcePage } from './calendar-model'
import { useInputLabels } from './input-labels'
import { usePlanningLabels } from './planning-labels'
import { PreferencesContext } from './preferences'
import { isWipOnly, resourceName, sectionIdOf, useResourceSections } from './useResourceSections'
import { dailyLoad, hourRange, loadInterval, minuteText, resourceWeek } from './resource-hours'
import { capabilities, quiet, schemaQuery, useLabels, useSubject } from './runtime'
import type { CatalogItem, Schema } from './schema'

type Props = { row: RecordRow; dark: boolean; csrfToken: string; disabled?: boolean }
type Week = { days: Date[]; zone: string }
const hoursObject = 'ResourceWorkingHours'
const names = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const
const daysOfWeek = names.map((key, index) => ({ key, day: index + 1 }))
const dayValues = daysOfWeek.map(({ day }) => String(day))

export function ResourceSchedule({ children, ...props }: Props & { children: (slot?: CardCommandSlot) => ReactNode }) {
  const { t } = usePlanningLabels(props.dark)
  const { action } = useLabels(props.dark)
  const subject = useSubject()
  const catalog = useQueryClient().getQueryData<{ items: CatalogItem[] }>(['crm', 'catalog', subject])
  const hours = catalog?.items.find(item => item.object === hoursObject && item.actions.includes('read'))
  const capacity = useBookingAccess() && !props.row.bookingRestricted
  const linked = !!(hours || capacity) && !!sectionIdOf(props.row)
  const sections = useResourceSections(props.csrfToken, linked)
  const [open, show] = useState(false)
  if (!hours && !capacity || linked && sections.isPending || isWipOnly(props.row, sections.data)) return children()
  const command = { id: 'hours', label: t('availability'), icon: <IconCalendarTime />, disabled: props.disabled, onClick: () => show(true) }
  return <>
    {children({
      commands: [command],
      control: <ButtonControl label={command.label} iconOnly appearance={action} leading={command.icon}
        onClick={command.onClick} disabled={command.disabled} />,
    })}
    {open && <Schedule {...props} sections={sections.data} hours={hours} capacity={!!capacity} close={() => show(false)} />}
  </>
}

function Schedule({ hours, capacity, sections, close, ...props }: Props & {
  hours?: CatalogItem; capacity: boolean; sections?: ReadonlyMap<string, RecordRow>; close: () => void
}) {
  const { dark, row } = props
  const { t, primary } = usePlanningLabels(dark)
  const [busy, setBusy] = useState(false)
  const [booking, reserve] = useState(false)
  const [offset, setOffset] = useState(0)
  const zone = row.values.timeZone
  const { firstDayOfWeek } = useContext(PreferencesContext)
  const week = useMemo<Week | undefined>(() => {
    if (typeof zone !== 'string' || row.ruleStates?.timeZone?.visible === false) return
    try {
      return { zone, days: resourceWeek(zone, offset, new Date(), firstDayOfWeek) }
    } catch {
      return
    }
  }, [zone, row.ruleStates?.timeZone?.visible, offset, firstDayOfWeek])
  const client = useQueryClient()
  const title = t('availability') + ' · ' + resourceName(row, sections)
  return <FieldSet usage="admin" layout="tile">
    <Modal open onClose={() => { if (!busy && !booking) close() }} title={title}>
      <div className="grid w-2xl max-w-full grid-cols-1 gap-3 p-4">
        <h2 className="font-semibold">{title}</h2>
        {!week ? <Alert dark={dark} tone="warning" title={t('zoneRequired')} /> : <>
          <div className="flex flex-wrap gap-3 text-sm text-muted">
            <span>{week.zone}</span>
            {typeof row.values.capacity === 'number' && <span>{t('capacity')} · {row.values.capacity}</span>}
            {typeof row.values.taskWipLimit === 'number' && <span>{t('taskWipLimit')} · {row.values.taskWipLimit}</span>}
            {typeof row.values.wipLimit === 'number' && <span>{t('wipLimit')} · {row.values.wipLimit}</span>}
          </div>
          {capacity && <Workload {...props} week={week} move={delta => setOffset(value => value + delta)} />}
          {hours && <Hours {...props} setBusy={setBusy} actions={hours.actions} />}
        </>}
        <div className="sticky bottom-0 flex justify-end gap-2 border-t border-divider bg-surface py-2">
          <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} disabled={busy} onClick={close} />
          {week && capacity && <ButtonControl label={t('booking')} appearance={primary} disabled={busy} onClick={() => reserve(true)} />}
        </div>
      </div>
    </Modal>
    {booking && week && <BookingDialog dark={dark} csrfToken={props.csrfToken} day={offset ? week.days[0] : new Date()}
      resources={[row]} sections={sections} close={() => reserve(false)}
      done={() => {
        reserve(false)
        for (const key of ['planning', 'task-workspace']) void client.invalidateQueries({ queryKey: ['crm', key] })
      }} />}
  </FieldSet>
}

function Workload({ row, dark, csrfToken, week: { days, zone }, move }: Props & { week: Week; move: (delta: number) => void }) {
  const { t, input, context, problem } = usePlanningLabels(dark)
  const range = { start: days[0], end: days[7] }
  const slots = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'load', row.id, range], initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => resourcePage(range, [row.id], csrfToken, pageParam, signal),
    getNextPageParam: page => page.nextCursor || undefined,
    refetchInterval: 15000,
  })
  const capacity = typeof row.values.capacity === 'number' && row.ruleStates?.capacity?.visible !== false ? row.values.capacity : undefined
  const items = [...new Map(slots.data?.pages.flatMap(page => page.items.map(slot => [slot.id, slot] as const))).values()]
  const load = dailyLoad(days, items, capacity)
  const label = new Intl.DateTimeFormat(context.locale, { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short' })
  const count = new Intl.NumberFormat(context.locale, { maximumFractionDigits: 1 })
  const ratio = new Intl.NumberFormat(context.locale, { style: 'percent', maximumFractionDigits: 1 })
  return <section className="grid gap-1">
    <div className="flex items-center gap-1">
      <h3 className="me-auto font-semibold">{t('load')}</h3>
      <ButtonControl label={t('previousWeek')} appearance={input} iconOnly leading={<IconChevronLeft />} onClick={() => move(-1)} />
      <ButtonControl label={t('nextWeek')} appearance={input} iconOnly leading={<IconChevronRight />} onClick={() => move(1)} />
    </div>
    <p className="text-sm text-muted">{t('visibleLoad')}</p>
    {slots.isError ? <>
      <Alert dark={dark} tone="error" title={problem(slots.error)} />
      <ButtonControl label={t('retry')} appearance={dialogSecondary(dark)} onClick={() => void slots.refetch()} />
    </> : slots.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : <>
      <RecordList readOnly data={load} rowId={item => item.date.toISOString()} label={t('load')} emptyLabel={t('unseen')}>
        {({ date, hours, fraction }) => <div className="flex flex-1 items-center gap-2 text-sm tabular-nums">
          <span className="w-28">{label.format(date)}</span>
          {fraction !== undefined && <>
            <span className="h-2 flex-1 overflow-hidden rounded bg-elevated">
              <span className="block h-full bg-accent" style={{ width: Math.min(fraction * 100, 100) + '%' }} />
            </span>
            <span>{ratio.format(fraction)}</span>
          </>}
          <span className="min-w-20 text-end">{count.format(hours)} {t('hours')}</span>
        </div>}
      </RecordList>
      {items.some(row => !loadInterval(row)) && <Alert dark={dark} tone="warning" title={t('unseen')} />}
      {slots.hasNextPage && <ButtonControl label={t('moreLoad')} appearance={dialogSecondary(dark)} disabled={slots.isFetching}
        onClick={() => void slots.fetchNextPage()} />}
    </>}
  </section>
}

type HoursProps = Props & { setBusy: (busy: boolean) => void; actions: string[] }

function Hours(props: HoursProps) {
  const { csrfToken, row, dark, actions } = props
  const { t, context, problem } = usePlanningLabels(dark)
  const subject = useSubject()
  const schema = useQuery(schemaQuery(subject, hoursObject, context.locale))
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'hours', subject, row.id, schema.data?.revision], enabled: schema.isSuccess,
    queryFn: async ({ signal }) => {
      const shifts = await relatedRows(hoursObject, 'resource', row.id, csrfToken, signal)
      const grants = new Map<string, string[]>()
      if (actions.includes('update') || actions.includes('delete') || actions.includes('archive')) {
        for (let offset = 0; offset < shifts.length; offset += 100) {
          const batch = shifts.slice(offset, offset + 100)
          const page = capabilities.parse(await request('records/' + hoursObject + '/capabilities',
            { method: 'POST', csrfToken, body: { ids: batch.map(entry => entry.id) } }, signal))
          if (page.revision !== schema.data?.revision) throw new RecordRequestError(409)
          for (const grant of page.items) {
            if (batch.find(item => item.id === grant.id)?.version === grant.version) grants.set(grant.id, grant.actions)
          }
        }
      }
      return { shifts, grants }
    },
  })
  const error = result.error ?? schema.error
  if (error) return <>
    <Alert dark={dark} tone="error" title={problem(error)} />
    <ButtonControl label={t('retry')} appearance={dialogSecondary(dark)}
      onClick={() => { if (schema.isError) void schema.refetch(); else void result.refetch() }} />
  </>
  if (!schema.data || !result.data) return <ShellLoading>{t('loading')}</ShellLoading>
  return <WeekEditor {...props} {...result.data} schema={schema.data} refresh={() => void result.refetch()} />
}

type Draft = { source?: RecordRow; days: string[]; name: string; start: string; end: string }
const editable = ['name', 'weekday', 'startMinute', 'endMinute']

function WeekEditor({ row, dark, csrfToken, actions, setBusy, shifts, grants, schema, refresh }: HoursProps & {
  shifts: RecordRow[]; grants: Map<string, string[]>; schema: Schema; refresh: () => void
}) {
  const { t, primary, problem } = usePlanningLabels(dark)
  const labels = useInputLabels()
  const [draft, setDraft] = useState<Draft>()
  const keys = useRef(new Map<string, string>())
  const [saved, count] = useState(0)
  const range = draft && hourRange(draft.start, draft.end)
  const create = actions.includes('create') && ['resource', ...editable].every(key => schema.fields[key]?.create)
  const canEdit = (shift: RecordRow) => shifts.find(item => item.id === shift.id)?.version === shift.version &&
    grants.get(shift.id)?.includes('update') &&
    editable.every(key => schema.fields[key]?.update && shift.ruleStates?.[key]?.editable !== false)
  const commit = useMutation({
    ...quiet,
    mutationFn: async () => {
      if (!draft || !range || !draft.days.length || !draft.name.trim()) return
      const { source } = draft
      if (source ? !canEdit(source) || draft.days.length !== 1 : !create) throw new RecordRequestError(403)
      count(0)
      for (const day of draft.days) {
        const values = { name: draft.name.trim(), weekday: Number(day), ...range }
        const body = source ? { version: source.version, values } : { values: { ...values, resourceId: row.id } }
        const path = 'records/' + hoursObject + (source ? '/' + source.id : '')
        const fingerprint = hashKey([path, body])
        if (!keys.current.has(fingerprint)) keys.current.set(fingerprint, crypto.randomUUID())
        const idempotencyKey = keys.current.get(fingerprint)!
        recordRow.parse(await request(path, { method: source ? 'PATCH' : 'POST', body, csrfToken, idempotencyKey }))
        count(value => value + 1)
      }
    },
    onMutate: () => setBusy(true),
    onSuccess() { setDraft(undefined); keys.current.clear() },
    onSettled() { setBusy(false); refresh() },
  })
  const visible = shifts.filter(item => editable.every(key => item.ruleStates?.[key]?.visible !== false) &&
    typeof item.values.weekday === 'number' && typeof item.values.name === 'string' &&
    typeof item.values.startMinute === 'number' && typeof item.values.endMinute === 'number')
    .sort((a, b) => Number(a.values.startMinute) - Number(b.values.startMinute))
  const stale = draft?.source && !canEdit(draft.source)
  return <section className="grid gap-2">
    <h3 className="font-semibold">{t('workingHours')}</h3>
    {!shifts.length && <p className="text-sm text-muted">{t('unlimited')}</p>}
    {shifts.length > visible.length && <Alert dark={dark} tone="warning" title={t('hiddenShifts')} />}
    <RecordList readOnly data={daysOfWeek} rowId={item => item.key} label={t('workingHours')} emptyLabel={t('unlimited')}>
      {({ key, day }) => {
        const entries = visible.filter(entry => entry.values.weekday === day)
        return <div className="flex flex-1 flex-wrap items-center gap-1">
          <strong className="w-28">{t(key)}</strong>
          <div className="grid min-w-0 flex-1 gap-1">
            {entries.map(item => {
              const start = minuteText(Number(item.values.startMinute))
              const end = minuteText(Number(item.values.endMinute))
              const title = String(item.values.name)
              const ops = grants.get(item.id)
              return <div key={item.id} className="flex flex-wrap items-center gap-1">
                <span className="me-auto">{title} · {start}–{end === '00:00' ? '24:00' : end}</span>
                {!draft && canEdit(item) && <ButtonControl label={t('edit')} appearance={dialogSecondary(dark)}
                  onClick={() => setDraft({ source: item, days: [String(day)], name: title, start, end })} />}
                {!draft && (ops?.includes('delete') || ops?.includes('archive')) &&
                  <Lifecycle schema={schema} dark={dark} csrfToken={csrfToken} row={item}
                    operation={ops.includes('delete') ? 'delete' : 'archive'} done={refresh} />}
              </div>
            })}
          </div>
          {!draft && create && <ButtonControl label={t('addShift')} appearance={dialogSecondary(dark)}
            onClick={() => setDraft({ days: [String(day)], name: t('shift'), start: '09:00', end: '18:00' })} />}
        </div>
      }}
    </RecordList>
    {draft && <div className="grid grid-cols-1 gap-2" inert={commit.isPending}>
      <CrmField fieldType="short_text" widthUnits="full" dark={dark} required label={t('name')}>
        {control => <InputControl {...control} value={draft.name} onValueChange={name => setDraft({ ...draft, name })} />}
      </CrmField>
      {!draft.source && <div className="flex flex-wrap items-end gap-2">
        <CrmField fieldType="multi_enum" widthUnits="full" dark={dark} required label={t('days')}>
          {control => <MultiChoiceControl {...control} items={dayValues} value={draft.days}
            itemLabels={Object.fromEntries(names.map((name, i) => [i + 1, t(name)]))}
            removeLabel={t('remove')} emptyLabel={t('days')} onValueChange={days => setDraft({ ...draft, days })} />}
        </CrmField>
        <ButtonControl label={t('everyDay')} appearance={dialogSecondary(dark)} onClick={() => setDraft({ ...draft, days: dayValues })} />
        {draft.days.length > 1 && <span className="text-sm text-muted">{t('separate')}</span>}
      </div>}
      <div className="grid grid-cols-2 gap-2">
        {(['start', 'end'] as const).map(key =>
          <CrmField key={key} label={t(key)} fieldType="time" widthUnits="full" required dark={dark}
            issue={key === 'end' && !range ? t('invalidHours') : undefined}>
            {control => <CalendarControl {...control} kind="time" t={labels.t} locale={labels.locale}
              value={draft[key]} onValueChange={value => setDraft({ ...draft, [key]: value })} />}
          </CrmField>)}
      </div>
      <p className="text-sm text-muted">{t('midnight')}</p>
      {stale && <Alert dark={dark} tone="warning" title={t('conflict')} />}
      {commit.error && <Alert dark={dark} tone="error" title={problem(commit.error)}
        description={saved ? t('savedShifts') + ' · ' + saved : undefined} />}
      <div className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={() => { commit.reset(); setDraft(undefined); keys.current.clear() }} />
        <ButtonControl label={t('saveChanges')} appearance={primary} disabled={!range || stale || !draft.name.trim() || !draft.days.length}
          onClick={() => commit.mutate()} />
      </div>
    </div>}
  </section>
}
