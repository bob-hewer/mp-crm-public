import { useInfiniteQuery, useMutation, useQueries } from '@tanstack/react-query'
import { useState } from 'react'
import { recordRow, RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { standard } from '../ui/calendar/calendar-layouts'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { ShellCalendar } from '../ui/shell/ShellCalendar'
import { calendarEntry, calendarFields, calendarMove, loadCalendar, planningObjects, type Source } from './calendar-model'
import { Planning } from './Planning'
import { useCalendarDates, usePlanningLabels } from './planning-labels'
import { usePresentationUpdates } from './presentation'
import { quiet, capabilities, type Screen } from './runtime'
import { label } from './schema'

type Props = Screen & { open: (id: string) => void }
export function Calendar(props: Props) {
  const { schema, dark } = props
  const { input, primary, t } = usePlanningLabels(dark)
  const starts = calendarFields(schema)
  const canPlan = planningObjects.has(schema.object)
  const [planning, setPlanning] = useState(!starts.length || schema.object === 'PlanningResource')
  return <FieldSet usage="admin" stretch>
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto bg-surface p-3">
      {canPlan && !!starts.length && <div className="flex flex-wrap gap-2">
        <ButtonControl label={t('object')} appearance={planning ? input : primary} aria-pressed={!planning}
          onClick={() => setPlanning(false)} />
        <ButtonControl label={t('planning')} appearance={planning ? primary : input} aria-pressed={planning}
          onClick={() => setPlanning(true)} />
      </div>}
      {planning ? <Planning {...props} /> : <ObjectCalendar {...props} starts={starts} />}
    </div>
  </FieldSet>
}

function ObjectCalendar({ dark, schema, csrfToken, open, starts }: Props & { starts: string[] }) {
  const { input, t, context, problem } = usePlanningLabels(dark)
  const { range, datesSet, today } = useCalendarDates()
  const [startField, setStart] = useState(starts.includes('start') ? 'start' :
    starts.find(key => schema.fields[key].update) ?? starts[0])
  const ends = calendarFields(schema, startField)
  const [end, setEnd] = useState(startField === 'start' && ends.includes('end') ? 'end' : '')
  const title = schema.titleField
  const titleAttr = title && schema.fields[title]?.attributes[0]
  const source: Source = {
    object: schema.object, startField, endField: end || undefined,
    titleField: titleAttr && titleAttr.kind === 'text' && titleAttr.key === title ? title : undefined,
  }
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'calendar', schema.revision, source, range], enabled: !!range,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) => {
      const current = await loadCalendar(source, range!, csrfToken, pageParam, signal)
      if (current.scope.revision !== schema.revision) throw new RecordRequestError(409)
      return current
    },
    getNextPageParam: page => page.nextCursor || undefined,
  })
  usePresentationUpdates(result.data?.pages[0]?.scope, csrfToken, () => { void result.refetch() })
  const writable = schema.fields[startField].update && (!end || schema.fields[end].update)
  // Verify actions against each page's IDs and versions. Never substitute
  // a newer capability version into a move of an older calendar event.
  const pages = result.isError ? [] : result.data?.pages ?? []
  const rights = useQueries({ queries: writable ? pages.filter(page => page.items.length).map(page => ({
    ...quiet, queryKey: ['crm', 'calendar-actions', schema.object, schema.revision,
      page.items.map(({ row }) => [row.id, row.version]), page.scope.acl],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const ids = page.items.map(item => item.row.id)
      const grants = capabilities.parse(await request('records/' + schema.object + '/capabilities',
        { method: 'POST', csrfToken, body: { ids } }, signal))
      if (grants.revision !== schema.revision) throw new RecordRequestError(409)
      return grants.items
    },
  })) : [] })
  const allowed = new Map(rights.flatMap(page =>
    page.data?.filter(item => item.actions.includes('update')).map(item => [item.id, item.version] as const) ?? []))
  const move = useMutation({
    mutationFn: async ({ body, idempotencyKey }: { body: object; idempotencyKey: string }) =>
      recordRow.parse(await request('presentation/calendar/move', { method: 'POST', body, csrfToken, idempotencyKey })),
    onSettled: async () => { await result.refetch() },
  })
  const entries = pages.flatMap(page => page.items.map(item => calendarEntry(source, item))).filter(item => !!item)
  const records = Array.from(new Map(entries.map(item => [item.id, item])).values()).map(item => ({
    ...item, editable: !move.isPending && allowed.get(item.id) === item.version, durationEditable: !item.point &&
      !move.isPending && allowed.get(item.id) === item.version,
  }))
  const names = Object.fromEntries([...starts, ...ends].map(key => [key, label(key, schema.fields[key])]))
  const error = result.error ?? rights.find(item => item.error)?.error ?? move.error
  return <>
    <div className="flex flex-wrap items-end gap-2">
      <CrmField dark={dark} fieldType="enum" label={t('startField')}>
        {control => <SelectControl {...control} items={starts} value={startField} emptyLabel={t('empty')}
          itemLabels={names} onValueChange={key => { if (key) { setStart(key); setEnd('') } }} />}
      </CrmField>
      {!!ends.length && <CrmField dark={dark} fieldType="enum" label={t('endField')}>
        {control => <SelectControl {...control} items={['', ...ends]} value={end} emptyLabel={t('point')}
          itemLabels={{ ...names, '': t('point') }} onValueChange={key => setEnd(key ?? '')} />}
      </CrmField>}
      {result.hasNextPage && <ButtonControl label={t('loadEvents')} appearance={input} disabled={result.isFetching}
        onClick={() => void result.fetchNextPage()} />}
      {result.isFetching && <span role="status">{t('loading')}</span>}
    </div>
    {!!error && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={problem(error)} />
      <ButtonControl label={t('refresh')} appearance={input} onClick={() => {
        move.reset()
        void result.refetch()
        for (const grant of rights) void grant.refetch()
      }} />
    </div>}
    <ShellCalendar today={today} context={context} records={records} open={item => open(item.id)}
      setup={{ ...standard, options: { ...standard.options, datesSet, editable: false,
        views: { ...standard.options.views, timeGrid: { slotMinTime: '00:00:00' } } } }}
      onReschedule={(id, next, _, revert) => {
        const previous = records.find(item => item.id === id)
        if (!previous?.editable || next.allDay !== previous.allDay) return revert?.()
        move.mutate({ body: calendarMove(source, previous, next), idempotencyKey: crypto.randomUUID() },
          { onError: () => revert?.() })
      }} />
  </>
}
