import { z } from 'zod'
import { catalogColor, objectKey, type CatalogItem } from './schema'

const label = z.string().trim().min(1)
const root = { id: z.guid(), parentId: z.null(), label }
const parentId = z.guid().nullable()
const entry = z.discriminatedUnion('kind', [
  z.strictObject({ ...root, kind: z.literal('section') }),
  z.strictObject({ ...root, kind: z.literal('folder'), icon: z.string(), color: catalogColor }),
  z.strictObject({ ...root, kind: z.literal('link'), parentId, target: z.string() }),
  z.strictObject({ id: z.guid(), kind: z.literal('separator'), parentId }),
  z.strictObject({ id: z.string(), kind: z.literal('object'), parentId, objectKey, label: label.optional(), hidden: z.literal(true).optional() }),
])
export type NavigationEntry = z.infer<typeof entry>
const canHaveParent = (child: NavigationEntry) =>
  child.kind === 'link' || child.kind === 'object' || child.kind === 'separator'
export const canNest = (parent: NavigationEntry, child: NavigationEntry) =>
  parent.kind === 'folder' && canHaveParent(child)
export const navigationDocument = entry.array().refine(rows => {
  const byId = new Map(rows.map(row => [row.id, row]))
  if (byId.size !== rows.length) return false
  for (const row of rows) {
    if (row.kind === 'object' && row.id !== 'object-' + row.objectKey) return false
    if (row.parentId && byId.get(row.parentId)?.kind !== 'folder') return false
  }
  return true
})

// Keep placement for temporarily unavailable objects. The current catalog
// determines what is visible. An explicit removal must survive a new publication.
export function buildEntries(rows: NavigationEntry[], items: CatalogItem[]) {
  const known = new Set(rows.map(row => row.id))
  const entries = [...rows]
  for (const { object, navigation } of items) {
    const id = 'object-' + object
    if (navigation && !known.has(id)) entries.push({ id, kind: 'object', objectKey: object, parentId: null })
  }
  return entries
}

function moveSection(entries: NavigationEntry[], start: number, before?: string) {
  // Only root entries follow section boundaries. Folder children can be stored
  // anywhere in the array and must travel together in their own sibling order.
  const roots = new Set([entries[start].id])
  for (let i = start + 1; i < entries.length; i++) {
    const item = entries[i]
    if (item.kind === 'section') break
    if (item.parentId === null) roots.add(item.id)
  }
  const group: NavigationEntry[] = []
  const next: NavigationEntry[] = []
  for (const item of entries) {
    if (roots.has(item.parentId ?? item.id)) group.push(item)
    else next.push(item)
  }
  const index = before === undefined ? next.length : next.findIndex(item => item.kind === 'section' && item.id === before)
  if (index < 0) return entries
  next.splice(index, 0, ...group)
  return next
}

export function moveEntry(entries: NavigationEntry[], id: string, parentId: string | null, before?: string) {
  const source = entries.findIndex(item => item.id === id)
  const row = entries[source]
  if (!row) return entries
  if (parentId !== null && !entries.some(parent => parent.id === parentId && canNest(parent, row))) return entries
  if (row.kind === 'section') return moveSection(entries, source, before)
  return moveSibling(entries, row, parentId, before)
}

type SidebarEntry = { id: string; parentId: string | null }

export function moveSibling<T extends SidebarEntry>(entries: T[], row: T, parentId: string | null, before?: string) {
  const next = entries.filter(item => item.id !== row.id)
  const index = before ? next.findIndex(item => item.id === before && item.parentId === parentId) : next.length
  if (index < 0) return entries
  next.splice(index, 0, { ...row, parentId })
  return next
}

export function removeEntry(entries: NavigationEntry[], id: string) {
  const row = entries.find(item => item.id === id)
  if (!row) return entries
  if (row.kind === 'object') return entries.map(item => item === row ? { ...row, parentId: null, hidden: true as const } : item)
  return removeSidebarEntry(entries, row)
}

export function removeSidebarEntry<T extends SidebarEntry>(entries: T[], row: T) {
  const id = row.id
  const children = entries.filter(item => item.parentId === id).map(item => ({ ...item, parentId: null }))
  const next = entries.filter(item => item.parentId !== id)
  next.splice(next.indexOf(row), 1, ...children)
  return next
}

const destinations = new Set(['', 'profile', 'preferences', 'general', 'tasks', 'calendar', 'workflows'])
export function linkTarget(value: string, objects: ReadonlySet<string>) {
  try {
    const decoded = decodeURIComponent(value)
    if (/[\u0000-\u001f\\]/.test(decoded) || decoded.startsWith('//') || value.includes(' ')) return
    if (!/^(?:https?:\/\/|mailto:|tel:|\/crm(?:\/|$|\?|#))/i.test(value)) return
    const url = new URL(value, location.origin)
    if (url.username || url.password) return
    if (url.protocol === 'mailto:' || url.protocol === 'tel:') {
      if (url.pathname && !url.host) return { external: url.href }
      return
    }
    if (url.origin !== location.origin) return { external: url.href }
    const route = /^\/crm(?:\/([^/]+))?\/?$/.exec(url.pathname)
    if (!route) return
    const key = route[1] ?? ''
    if (!destinations.has(key) && !objects.has(key)) return
    return { path: url.pathname.slice(4) + url.search + url.hash }
  } catch {
    return
  }
}
