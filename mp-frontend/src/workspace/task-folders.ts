import { z } from 'zod'
import type { FolderEntry, ListEntry } from './task-lists'

const folder = z.strictObject({ kind: z.literal('folder'), id: z.guid(), parentId: z.null(), label: z.string().trim().min(1) })
const list = z.strictObject({ kind: z.literal('list'), id: z.guid(), parentId: z.guid().nullable() })
export const personalLayout = z.discriminatedUnion('kind', [folder, list]).array().refine(rows => {
  const byId = new Map(rows.map(row => [row.id, row]))
  return byId.size === rows.length && rows.every(row => !row.parentId || byId.get(row.parentId)?.kind === 'folder')
})
export type Folder = z.infer<typeof folder>
export type TaskMenuRow = z.infer<typeof personalLayout>[number]

// A stored list slot carries only its ID. Join it to the current authorized
// rows at display time, keeping slots for temporarily unavailable lists.
export function taskMenuLayout(entries: ListEntry[], saved: TaskMenuRow[] = [], folders: FolderEntry[] = []) {
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const known = new Set(saved.map(row => row.id))
  const positions = new Map<string, number>()
  const added: TaskMenuRow[] = []
  function addFolder(folder: FolderEntry) {
    if (known.has(folder.id)) return
    known.add(folder.id)
    added.push({ kind: 'folder', id: folder.id, parentId: null, label: folder.label })
    positions.set(folder.id, folder.position ?? Number.MAX_SAFE_INTEGER)
  }
  folders.forEach(addFolder)
  for (const { id, folder, position } of entries) {
    if (known.has(id)) continue
    if (folder) addFolder(folder)
    added.push({ kind: 'list', id, parentId: folder?.id ?? null })
    positions.set(id, position ?? Number.MAX_SAFE_INTEGER)
  }
  // Existing owners start with the original folder and position. An
  // invitation omits both attributes, placing a new list at the root.
  const rows = saved.concat(added.sort((a, b) => positions.get(a.id)! - positions.get(b.id)! || a.id.localeCompare(b.id)))
  const children = new Map<string, TaskMenuRow[]>()
  const roots: TaskMenuRow[] = []
  for (const row of rows) {
    if (row.parentId === null) roots.push(row)
    else {
      const siblings = children.get(row.parentId) ?? []
      siblings.push(row)
      children.set(row.parentId, siblings)
    }
  }
  return { rows, byId, roots, children: (id: string) => children.get(id) ?? [] }
}
