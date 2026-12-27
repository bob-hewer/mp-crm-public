import { createContext, useEffect, useRef, useState } from 'react'
import type { RecordRow, RecordValues } from '../records'
import { canReassignTask } from './task-summary'
import { useTaskEditor } from './TaskEditor'
import { canPlanTaskField, taskName, type TaskGrant } from './task-model'
import type { Schema } from './schema'

type Source = { scope: string; row: RecordRow; schema: Schema; grant: TaskGrant }
type Target = (source: Source) => { open?: () => void; drop?: () => void } | undefined
type Placement = { listId?: string; boardId?: string | null; stageId?: string }

// The list owns activation, local reordering and its full-row preview. A
// captured pointer stays on document.body when a different list or view
// unmounts that source. Follow only that pointer across the route change.
function followPointer(event: PointerEvent, source: Source, targets: WeakMap<Element, Target>,
  preview: HTMLElement, cancelLocal: () => void) {
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  const cancel = () => controller.abort()
  let point = event
  let hovered: HTMLElement | undefined
  let timer: number | undefined
  function locate() {
    let node = document.elementFromPoint(point.clientX, point.clientY)
    while (node && !targets.has(node)) node = node.parentElement
    if (!(node instanceof HTMLElement) || node.closest('[inert]')) return
    const target = targets.get(node)?.(source)
    if (target) return { node, ...target }
  }
  // After switching screens the original sensor no longer scrolls a wide
  // board. Keep the last date and the backlog reachable on a laptop.
  function scrollAtEdge() {
    if (controller.signal.aborted || preview.hidden) return
    const owner = document.elementFromPoint(point.clientX, point.clientY)
      ?.closest<HTMLElement>('.record-board, [role=tablist], [data-shell=menu] nav')
    if (!owner) return
    const bounds = owner.getBoundingClientRect()
    const vertical = owner.matches('nav')
    const start = vertical ? point.clientY - bounds.top : point.clientX - bounds.left
    const end = (vertical ? bounds.height : bounds.width) - start
    const step = start < 32 ? -18 : end < 32 ? 18 : 0
    if (step) owner.scrollBy(vertical ? 0 : step, vertical ? step : 0)
  }
  function track(e: PointerEvent) {
    if (e.pointerId !== event.pointerId) return
    point = e
    preview.style.transform = 'translate(' + (e.clientX + 12) + 'px,' + (e.clientY + 12) + 'px)'
    scrollAtEdge()
    const node = locate()?.node
    if (node === hovered) return
    window.clearTimeout(timer)
    hovered?.removeAttribute('data-task-destination')
    hovered = node
    if (!node) return
    node.setAttribute('data-task-destination', '')
    timer = window.setTimeout(() => {
      const current = locate()
      if (current?.node !== node || !current.open) return
      if (preview.hidden) cancelLocal()
      preview.textContent = taskName(source.row)
      preview.hidden = false
      current.open()
    }, 600)
  }
  controller.signal.onabort = () => {
    window.clearTimeout(timer)
    hovered?.removeAttribute('data-task-destination')
    preview.hidden = true
    preview.textContent = ''
  }
  // Unmounting the focused row also produces a blur. Only a window blur
  // should end the gesture before pointerup.
  window.addEventListener('blur', () => {
    if (preview.hidden) cancelLocal()
    cancel()
  }, { signal: controller.signal })
  window.addEventListener('keydown', key => { if (key.key === 'Escape') cancel() }, options)
  window.addEventListener('pointercancel', e => { if (e.pointerId === event.pointerId) cancel() }, options)
  window.addEventListener('scroll', () => track(point), options)
  window.addEventListener('pointermove', track, options)
  window.addEventListener('pointerup', e => {
    if (e.pointerId !== event.pointerId) return
    point = e
    const destination = locate()
    cancel()
    destination?.drop?.()
  }, options)
  track(event)
  return controller
}

export function useTaskDrag(scope: string | undefined, dark: boolean, csrfToken: string) {
  // The list and its projection can disappear before release. Ask the branch
  // editor to reload the source against the version captured on pickup.
  const editor = useTaskEditor({ dark, csrfToken, fields: [] })
  const [targets] = useState(() => new WeakMap<Element, Target>())
  const preview = useRef<HTMLDivElement>(null)
  const gesture = useRef<AbortController>(undefined)
  const active = !!scope
  useEffect(() => {
    if (active) return () => gesture.current?.abort()
    editor.show(undefined)
  }, [active, editor.show])

  function target(destination: Target) {
    return (node: HTMLElement | null) => {
      if (!node) return
      targets.set(node, destination)
      return () => { targets.delete(node) }
    }
  }

  function start(source: Source, event: PointerEvent, cancelLocal: () => void) {
    gesture.current?.abort()
    if (!preview.current) return
    const controller = followPointer(event, source, targets, preview.current, cancelLocal)
    gesture.current = controller
    controller.signal.addEventListener('abort', () => { gesture.current = undefined }, { once: true })
  }

  // An omitted board opens the picker. An explicit null means the backlog.
  function placement({ listId, boardId, stageId }: Placement, open?: () => void) {
    return target(({ row, schema, grant, scope: origin }) => {
      // A CRM board cannot supply a CRM record or change list membership.
      if (!listId && origin !== scope) return
      const initial: RecordValues = {}
      if (listId && listId !== (row.values.listId ?? origin)) initial.listId = listId
      if (boardId && boardId !== row.values.boardId) initial.boardId = boardId
      if (boardId === null && !initial.listId && row.values.boardId) initial.boardId = null
      if (stageId && stageId !== row.values.stageId) initial.stageId = stageId
      const changes = Object.keys(initial)
      const chooseBoard = boardId === undefined && canPlanTaskField(schema, row, grant, 'boardId')
      if (!changes.every(key => canPlanTaskField(schema, row, grant, key))) return
      if (!chooseBoard && !changes.length) return open ? { open } : undefined
      return { open, drop: () => editor.show({ object: 'Task', mode: 'move', row, initial, submitOnDrop: !chooseBoard }) }
    })
  }

  function grouping(view: 'week' | 'assignee', open?: () => void, drop?: (source: Source) => void) {
    return target(source => {
      const { row, schema, grant } = source
      const week = view === 'week'
      const allowed = week ? canPlanTaskField(schema, row, grant, 'deadline') : canReassignTask(schema, row, grant)
      if (!allowed) return
      return { open, drop: () => drop ? drop(source) :
        editor.show({ object: 'Task', mode: week ? 'changeDeadline' : 'changeAssignee', row }) }
    })
  }

  const list = (id: string, select: () => void) => placement({ listId: id, boardId: null }, scope !== id ? select : undefined)
  const content = <>
    <div ref={preview} hidden aria-hidden className="pointer-events-none fixed top-0 left-0 z-50 max-w-64 truncate rounded-lg
      border border-record-selection bg-record-row px-3 py-2 text-sm text-record-ink shadow-lg" />
    {editor.content}
  </>
  return { start, placement, list, grouping, content }
}

export const TaskDragContext = createContext<ReturnType<typeof useTaskDrag> | undefined>(undefined)
