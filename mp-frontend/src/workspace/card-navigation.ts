import { createContext } from 'react'
import { matchPath, useLocation } from 'react-router'
import { z } from 'zod'
import { cardColumns, cardDefaults, type CardSettings } from './schema'

const cardSource = z.enum(['table', 'board', 'calendar', 'taskList', 'search', 'notification', 'relation', 'direct'])
export type ViewSource = 'table' | 'board' | 'calendar' | 'other'

// Keep the source in router history. A direct URL never implies that closing
// a dialog can go back to a previous page inside this application.
export function cardEntry(source: z.infer<typeof cardSource> | 'other', pushed = true) {
  return { cardSource: source, cardBack: pushed }
}
const cardState = z.object({ cardSource: cardSource.or(z.literal('other')), cardBack: z.boolean() })

export function recordOpening(target: CardSettings | undefined, state: unknown, draft: boolean) {
  const entry = cardState.safeParse(state).data
  const origin = entry?.cardSource ?? 'direct'
  const column = cardColumns[origin === 'relation' || origin === 'calendar' || origin === 'board' ? origin : 'direct']
  const key = draft ? column.createRecordCard : column.openRecord
  const mode = target?.[key] ?? cardDefaults[key]
  return { origin, mode, back: !!entry?.cardBack && (origin === 'relation' || mode === 'dialog') }
}

const address = z.object({
  object: z.string().max(128), section: z.string().max(132).optional(), key: z.string().max(128).optional(),
  cardSource: z.string().optional(), cardBack: z.boolean().optional(), searchEntry: z.guid().optional(),
})
export type WorkspaceAddress = z.infer<typeof address>
const trail = z.array(address)

// Keep only route identifiers in history. The destination still has to resolve
// against the signed-in user's catalog and fetch its own authorized projection.
export function linkedCard(source: Parameters<typeof cardEntry>[0], location: { pathname: string; state: unknown }) {
  const entry = cardEntry(source)
  const params = matchPath('/crm/:object/:section?/:key?', location.pathname)?.params
  const state = z.object({ cardSource: z.string().optional(), cardBack: z.boolean().optional(), searchEntry: z.guid().optional(), cardTrail: trail.optional() })
    .safeParse(location.state).data
  const parent = address.safeParse({ ...params, searchEntry: state?.searchEntry, cardSource: state?.cardSource, cardBack: state?.cardBack })
  return parent.success ? { ...entry, cardTrail: [...state?.cardTrail ?? [], parent.data] } : entry
}

export function useLinkedCard(source: Parameters<typeof cardEntry>[0]) {
  return linkedCard(source, useLocation())
}

// Selecting a sibling in the workspace reuses the current history entry.
// Only explicit relation links and drafts introduce another editor level.
export function workspaceCard(source: Exclude<Parameters<typeof cardEntry>[0], 'relation'>, location: Parameters<typeof linkedCard>[1]) {
  const state = linkedCard(source, location)
  const previous = 'cardTrail' in state ? state.cardTrail : undefined
  if (previous && previous.length > 1 && previous.at(-1)?.section === 'record') {
    return { replace: true, state: { ...state, cardTrail: previous.slice(0, -1) } }
  }
  return { replace: false, state }
}

export function useWorkspaceCard(source: Parameters<typeof workspaceCard>[0]) {
  return workspaceCard(source, useLocation())
}

export function cardRoutes(route: Partial<WorkspaceAddress>, state: unknown, service: (object: string) => boolean, tasks: boolean) {
  const page = { ...route }
  if (!route.object || !['record', 'draft'].includes(route.section ?? '') || !z.guid().safeParse(route.key).success) {
    return { page, cards: [] }
  }
  const current = { ...route, object: route.object }
  const previous = z.object({ cardBack: z.literal(true), cardTrail: trail }).safeParse(state).data?.cardTrail ?? []
  const base = previous[0] ?? current
  if (tasks && (base.section === 'record' || base.section === 'draft') && service(base.object)) {
    return { page: { object: 'tasks', section: 'all', key: undefined }, cards: [...previous, current] }
  }
  if (previous.length) return { page: base, cards: [...previous.slice(1), current] }
  return { page, cards: [] }
}


// The workspace owns the current route even if a confirmation unmounts
// before its HTTP response, or the live subscription wins the race.
export const PatchConfirmed = createContext<() => void>(() => {})
export const RetireCard = createContext<(object: string, id: string, removed?: boolean) => void>(() => {})

export function recoveryRoute(route: Partial<WorkspaceAddress>, state: unknown,
  available: (object: string) => boolean, service: (object: string) => boolean, home?: string) {
  const history = z.object({ cardTrail: trail }).safeParse(state).data?.cardTrail ?? []
  const parents = history.filter(item => available(item.object) &&
    !(item.object === route.object && item.key === route.key) &&
    (item.section !== 'record' && item.section !== 'draft' || z.guid().safeParse(item.key).success))
  const parent = parents.pop()
  if (parent) {
    const path = [parent.object, parent.section, parent.key].filter(Boolean).map(segment => encodeURIComponent(segment!))
    return { path: '/crm/' + path.join('/'), destination: parent.object, state: {
      ...parent, cardTrail: parents.length ? parents : undefined,
    } }
  }
  const destination = route.object && available(route.object) ? service(route.object) ? 'tasks' : route.object : home
  return { destination, path: destination === 'tasks' ? '/crm/tasks/all' : destination ? '/crm/' + destination : '/crm' }
}
