import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { Temporal } from 'temporal-polyfill'
import type { RecordValues } from '../../records'
import { rangeSeparator } from '../../ui/calendar-values'
import { FieldSet } from '../../ui/field-presentation'
import { cardSchedule } from '../card-schedule'
import { PreferencesContext } from '../preferences'
import type { FieldInfo, Schema } from '../schema'
import { QuickTaskForm } from '../TaskQuickForm'
import type { Row } from './Cards'
import { dark, t, type Lane } from './model'

const priority: FieldInfo = {
  type: 'enum', create: true, update: true, multiple: false, attributes: [],
  settings: { options: [
    { key: 'high', label: t('Высокий'), color: '#dc2626' },
    { key: 'normal', label: t('Обычный'), color: '#64748b' },
    { key: 'low', label: t('Низкий'), color: '#0284c7' },
  ] },
}

const scheduleTypes = { start: 'datetime', end: 'datetime', allDay: 'boolean', deadline: 'datetime', duration: 'integer' }
const schema: Schema = {
  object: 'Task', revision: 'demo', maxHops: 0,
  schedule: { start: 'start', end: 'end', allDay: 'allDay', deadline: 'deadline', duration: 'duration' },
  fields: Object.fromEntries(Object.entries(scheduleTypes).map(([key, type]) => [key, {
    type, multiple: false, create: true, update: true,
    attributes: [{ key, role: 'value', kind: type, sortable: true }],
  }])),
}
const fields = new Set(['name', 'priority', ...Object.keys(scheduleTypes)])
const initial: RecordValues = { priority: 'normal' }

function useEntryMotion() {
  const frame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const host = frame.current!
    const content = host.firstElementChild!
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let height = content.getBoundingClientRect().height
    let resize: Animation | undefined
    let open = false
    const observer = new ResizeObserver(([entry]) => {
      const next = entry.contentRect.height
      if (next === height) return
      const row = content.querySelector('form > div:has(button[type=submit])')
      const opening = !!row && !open
      open = !!row
      const previous = resize?.playState === 'running' ? host.getBoundingClientRect().height : height
      resize?.cancel()
      height = next
      if (reduced.matches || !previous || !next) return
      resize = host.animate([
        { height: previous + 'px', overflow: 'clip' }, { height: next + 'px', overflow: 'clip' },
      ], { duration: 150, easing: 'cubic-bezier(.22,.75,.25,1)' })
      if (!row || !opening) return

      // The two sides start together at the centre of the revealed row.
      // Measure the final positions so this still works when the controls wrap.
      const bounds = row.getBoundingClientRect()
      const center = bounds.left + bounds.width / 2
      row.querySelectorAll('button').forEach(button => {
        const rect = button.getBoundingClientRect()
        const offset = center - rect.left - rect.width / 2
        // Fade relative to the control's own opacity, including its disabled state.
        button.animate([
          { transform: 'translateX(' + offset + 'px) scale(.2)', filter: 'opacity(0)' },
          { transform: 'translateX(0) scale(1)', filter: 'opacity(1)' },
        ], { duration: 205, delay: 140, easing: 'cubic-bezier(.2,.85,.25,1.08)', fill: 'backwards' })
      })
    })
    observer.observe(content)
    return () => { observer.disconnect(); resize?.cancel() }
  }, [])
  return frame
}

export function TaskEntry({ lane, create }: { lane: Lane; create: (row: Row) => void }) {
  const frame = useEntryMotion()
  const { timeZone } = useContext(PreferencesContext)
  const [values, setValues] = useState<RecordValues>(initial)
  const [generation, reset] = useState(0)
  const title = String(values.name ?? '').trim()
  function clear() {
    setValues(initial)
    reset(previous => previous + 1)
  }
  function submit() {
    if (!title) return
    const id = crypto.randomUUID()
    const taskSchedule = cardSchedule({ schema, row: { object: 'Task', id, values }, draft: true, grants: [] }, timeZone)?.value
    // Calendar and filter fields use local dates. The card keeps both times
    // and the independent deadline, including for an all-day interval.
    const [first, last] = taskSchedule?.range.split(rangeSeparator) ?? []
    create({
      id, title, lane: lane.id, owner: '', amount: 0, tags: [], taskSchedule,
      priority: values.priority === 'high' || values.priority === 'low' ? values.priority : 'normal',
      start: first || taskSchedule?.endpoints?.start?.slice(0, 10) || undefined,
      date: last || taskSchedule?.endpoints?.end?.slice(0, 10) || taskSchedule?.deadline.slice(0, 10) || '',
      duration: typeof values.duration === 'number' ? values.duration / 3600 : 0,
      createdAt: Temporal.Now.plainDateISO(timeZone).toString(),
    })
    clear()
  }
  return <div ref={frame} data-task-entry="" className="relative -mx-2 mb-2 min-w-0 shrink-0 rounded-b-lg bg-elevated
    focus-within:bg-surface motion-safe:transition-colors motion-safe:duration-150">
    <div>
      <FieldSet usage="admin" layout="tile" locale="ru">
        <QuickTaskForm key={generation} compact dark={dark} values={values} priority={priority}
          busy={false} disabled={!title} ready available={name => fields.has(name)}
          prepare={() => undefined} render={() => null} change={patch => setValues(previous => ({ ...previous, ...patch }))}
          submit={submit} discard={clear}>{null}</QuickTaskForm>
      </FieldSet>
    </div>
  </div>
}
