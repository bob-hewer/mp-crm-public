import type { CalendarOptions } from '@fullcalendar/react'
import type { GanttTask } from '@mp-crm/fullcalendar-gantt'
import { addDays, set } from 'date-fns'
import { useMemo, useRef, useState } from 'react'
import type { SharedBooking } from './AssignmentTimeline'
import { GanttView } from './GanttView'
import { isAssignee, previewResources, type team } from './sample-resources'
import { taskColor, type CalendarPreviewProps, type CalendarSelection, type TaskAppearance } from './calendar-layouts'

export type PlanningAssignments = readonly { task: string; resource: string; suffix: string }[]

type Sample = Omit<GanttTask, 'id' | 'title' | 'color'> & TaskAppearance & {
  id: CalendarSelection['name']
  assignee: keyof typeof team
}

type Step = Omit<GanttTask, 'title' | 'color'> & TaskAppearance & {
  name: CalendarSelection['name']
  suffix?: string
  assignee: string
}

function project(today: Date, assignments?: PlanningAssignments): Step[] {
  const at = (hours: number, minutes = 0) => set(today, { hours, minutes })
  const day = (offset: number) => addDays(at(12), offset)
  // Longer stages on both sides keep the same project in view across week and year boundaries.
  const sample: Sample[] = [
    { id: 'preparation', board: 'recording', assignee: 'conductor', start: day(-150), end: day(-1), deadline: day(0) },
    { id: 'arrangement', board: 'recording', parentId: 'preparation', assignee: 'arranger', start: day(-150), end: day(-24), deadline: day(-18) },
    { id: 'band', board: 'recording', parentId: 'preparation', assignee: 'conductor', start: day(-16), end: day(-5), predecessors: ['arrangement'] },
    { id: 'demo', board: 'recording', parentId: 'preparation', assignee: 'producer', start: day(-4), end: day(-1), predecessors: ['band'] },
    { id: 'recording', board: 'recording', assignee: 'producer', start: at(8), end: at(14, 30), deadline: at(17) },
    { id: 'drums', board: 'recording', parentId: 'recording', assignee: 'drummer', start: at(8, 30), end: at(10, 30), predecessors: ['demo'] },
    { id: 'guitars', board: 'recording', palette: 'cyan', parentId: 'recording', assignee: 'guitarist', start: at(11, 30), end: at(13, 30), predecessors: ['drums'] },
    { id: 'vocal', board: 'recording', palette: 'rose', parentId: 'recording', assignee: 'singer', start: at(10), end: at(12), deadline: at(13, 30) },
    { id: 'takesReady', board: 'recording', parentId: 'recording', assignee: 'editor', start: at(14, 30), end: at(14, 30), milestone: true,
      predecessors: ['guitars', 'vocal'] },
    { id: 'postproduction', board: 'postproduction', assignee: 'editor', start: at(15), end: at(23, 30) },
    { id: 'mixing', board: 'postproduction', parentId: 'postproduction', assignee: 'soundEngineer', start: at(15), end: at(17, 30), deadline: at(19),
      predecessors: ['takesReady'] },
    { id: 'review', board: 'postproduction', parentId: 'postproduction', assignee: 'producer', additionalResourceIds: ['studioA', 'recorder'],
      start: at(18, 30), end: at(19, 30), predecessors: ['mixing'] },
    { id: 'mastering', board: 'postproduction', parentId: 'postproduction', assignee: 'editor', start: at(20), end: at(22), deadline: at(23),
      predecessors: ['review'] },
    { id: 'masterReady', board: 'postproduction', parentId: 'postproduction', assignee: 'soundEngineer', start: at(23, 30), end: at(23, 30), milestone: true,
      predecessors: ['mastering'] },
    { id: 'release', board: 'release', assignee: 'producer', start: day(1), end: day(150), deadline: day(180) },
    { id: 'artwork', board: 'release', parentId: 'release', assignee: 'artist', start: day(1), end: day(5), predecessors: ['masterReady'] },
    { id: 'video', board: 'release', parentId: 'release', assignee: 'editor', start: day(7), end: day(23), predecessors: ['artwork'] },
    { id: 'videoEditing', board: 'release', parentId: 'video', assignee: 'editor', start: day(10), end: day(20), deadline: day(22) },
    { id: 'colorGrade', board: 'release', parentId: 'videoEditing', assignee: 'artist', start: day(16), end: day(18), deadline: day(19) },
    { id: 'promotion', board: 'release', parentId: 'release', assignee: 'producer', start: day(31), end: day(150), deadline: day(175),
      predecessors: ['video'] },
  ]
  const steps: Step[] = sample.map(task => ({ ...task, name: task.id }))
  if (assignments?.length) {
    const { start, end, board, palette } = sample.find(task => task.id === 'guitars')!
    for (const { task, resource, suffix } of assignments) {
      steps.push({ id: task, name: 'guitars', suffix, board, palette, assignee: resource, start, end })
    }
  }
  return steps
}

function projectResources(text: CalendarPreviewProps['text'], today: Date, assignments?: PlanningAssignments) {
  const catalog = previewResources(text, today, 'people')
  if (!assignments?.length) return catalog
  const template = catalog.rows.find(row => row.id === 'guitarist')!
  const category = { id: 'sessions', title: text('guitars') }
  const rows = assignments.map(({ resource: id, suffix }) => {
    catalog.limits.set(id, template.limit)
    catalog.hours.set(id, template.hours)
    return { ...template, category, id, title: template.title + suffix }
  })
  return { ...catalog, rows: [...catalog.rows, ...rows] }
}

export function GanttPreview({ context, text, today, open, combined = false, assignments }: CalendarPreviewProps & {
  combined?: boolean; assignments?: PlanningAssignments
}) {
  const firstView = useRef(true)
  const catalog = useMemo(() => combined ? projectResources(text, today, assignments) : undefined, [combined, text, today, assignments])
  const reservations = useMemo<SharedBooking[]>(() => {
    if (!combined) return []
    const at = (hours: number, minutes = 0) => set(today, { hours, minutes })
    return [
      { id: 'broadcast/podcast', color: taskColor({ board: 'broadcasts' }), title: text('otherBroadcast', { title: text('podcast') }),
        assignee: 'producer', start: at(8, 30), end: at(11) },
      { id: 'broadcast/voiceover', color: taskColor({ board: 'broadcasts' }), title: text('otherBroadcast', { title: text('voiceover') }),
        assignee: 'singer', start: at(18), end: at(21) },
    ]
  }, [combined, text, today])
  const [steps, setSteps] = useState<readonly Step[]>(() => project(today, assignments))
  const tasks = useMemo(() => steps.map(step => ({
    ...step, title: text(step.name) + (step.suffix ?? ''), color: taskColor(step),
  })), [steps, text])
  const suffixes = useMemo(() => new Map(assignments?.map(row => [row.resource, row.suffix])), [assignments])
  function owner(current?: string, proposal?: string) {
    const id = proposal && (isAssignee(proposal) || suffixes.has(proposal)) ? proposal : current ?? ''
    return isAssignee(id) ? { assignee: id, resourceSuffix: '' } :
      { assignee: 'guitarist' as const, resourceSuffix: suffixes.get(id) ?? '' }
  }
  // Start the paired demo on today's recording session alongside its assignees.
  const startView: CalendarOptions['resourceLaneDidMount'] = ({ el, resource }) => {
    if (!combined || !firstView.current || resource.id !== 'recording') return
    requestAnimationFrame(() => {
      const body = el.closest<HTMLElement>('[data-timeline-canvas=body]')
      if (!body?.isConnected || !firstView.current) return
      firstView.current = false
      body.parentElement!.scrollTop = el.getBoundingClientRect().top - body.getBoundingClientRect().top
    })
  }
  return <GanttView context={context} today={today} text={text} tasks={tasks} catalog={catalog} enforceCapacity
    resourceLaneDidMount={startView} reservations={reservations}
    onPropose={next => { setSteps(next); return true }}
    assigneeName={(current, proposal) => {
      const { assignee, resourceSuffix } = owner(current, proposal)
      return text(assignee) + resourceSuffix
    }}
    open={id => {
      const task = tasks.find(item => item.id === id)
      if (task) open({ ...task, ...owner(task.assignee), date: task.start, allDay: false, extraFields: catalog?.extraFields(task) })
    }} />
}
