import { useMemo, useState } from 'react'
import { z } from 'zod'
import { lineLayouts } from '../records/RecordLine'
import type { ObjectKey } from './search-data'

export const previewUsers = ['contact1', 'contact2', 'contact3'] as const
export type PreviewUser = typeof previewUsers[number]
export const administrator = previewUsers[0]
export const viewKinds = ['table', 'list', 'kanban', 'calendar'] as const
export const groupKeys = ['none', 'stage', 'owner'] as const

const user = z.enum(previewUsers)
export const viewSort = z.array(z.object({ field: z.enum(['title', 'detail', 'stage', 'owner', 'amount']), desc: z.boolean() }))
const definition = z.object({
  id: z.string().min(1),
  object: z.string(),
  kind: z.enum(viewKinds),
  name: z.string().optional(),
  owner: user,
  scope: z.enum(['personal', 'shared']),
  recipients: z.array(user),
  filter: z.string(),
  sort: viewSort,
  group: z.enum(groupKeys),
  layout: z.enum(lineLayouts).default('twoLines'),
})
export type ShellView = z.infer<typeof definition>
const saved = z.object({
  views: z.array(definition),
  selected: z.record(z.string(), z.string()),
})
type Library = z.infer<typeof saved>
const storageKey = 'mp-crm.storybook.views.v1'

// Demo identities and recipients are confined to the shell story. The API has
// separate capabilities and does not expose a recipient list for personal views.
export function newView(object: ObjectKey, owner: PreviewUser, kind: ShellView['kind'], id: string): ShellView {
  return {
    id, object, owner, kind, scope: 'personal', recipients: [],
    group: kind === 'kanban' ? 'stage' : 'none', layout: 'twoLines', sort: [], filter: '',
  }
}

export function changeKind(view: ShellView, kind: ShellView['kind']): ShellView {
  if (kind === view.kind) return view
  return { ...view, kind, group: kind === 'kanban' ? 'stage' : 'none' }
}

export function availableViews(library: Library, object: ObjectKey, viewer: PreviewUser) {
  const local = library.views.filter(view => view.object === object)
  const defaults = viewKinds.map(kind => {
    const id = viewer + '-' + kind
    return local.find(view => view.id === id) ?? newView(object, viewer, kind, id)
  })
  const tabs = [...defaults, ...local.filter(view => !defaults.includes(view)
    && (view.owner === viewer || view.scope === 'shared' || view.recipients.includes(viewer)))]
  const key = object + '/' + viewer
  const active = tabs.find(view => view.id === library.selected[key]) ?? tabs[0]
  return { tabs, active, key }
}

function readLibrary(): Library {
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw) return saved.parse(JSON.parse(raw))
  } catch {
    // Embedded previews can disallow storage or contain an obsolete draft.
  }
  return { views: [], selected: {} }
}

export function useShellViews(object: ObjectKey, viewer: PreviewUser) {
  const [library, setLibrary] = useState(readLibrary)
  const { tabs, active, key } = useMemo(() => availableViews(library, object, viewer), [library, object, viewer])
  const [temporary, setTemporary] = useState<{ key: string; id: string; sort: ShellView['sort'] }>()
  // Manual ordering belongs to one viewer and tab for the lifetime of the story.
  // A drag can override a saved sort locally without changing another user's preset.
  const [orders, setOrders] = useState<Record<string, readonly string[]>>({})
  const orderKey = key + '/' + active.id
  const order = orders[orderKey]
  function onReorder(ids: readonly string[]) {
    setOrders(previous => ({ ...previous, [orderKey]: ids }))
  }
  const canEdit = active.owner === viewer
  function select(id: string, views = library.views) {
    const next = { views, selected: { ...library.selected, [key]: id } }
    setLibrary(next)
    setTemporary(undefined)
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      // Retain the selection and all changes for the mounted story.
    }
  }

  function save(view: ShellView) {
    if (view.owner !== viewer || (view.scope === 'shared' && viewer !== administrator)) return
    if (order && view.id === active.id && (view.sort.length || view.kind !== active.kind)) {
      setOrders(previous => {
        const next = { ...previous }
        delete next[orderKey]
        return next
      })
    }
    const exists = library.views.some(item => item.object === object && item.id === view.id)
    const views = exists
      ? library.views.map(item => item.object === object && item.id === view.id ? view : item)
      : [...library.views, view]
    select(view.id, views)
  }

  function onSort(sort: ShellView['sort']) {
    if (canEdit) save({ ...active, sort })
    else setTemporary({ key, id: active.id, sort })
  }

  const sort = temporary?.key === key && temporary.id === active.id ? temporary.sort : order ? [] : active.sort
  const view = sort === active.sort ? active : { ...active, sort }
  const remove = canEdit && !viewKinds.some(kind => active.id === viewer + '-' + kind)
    ? () => select(tabs[0].id, library.views.filter(item => item.id !== active.id || item.object !== object))
    : undefined
  return { tabs, view, select, save, remove, onSort, canEdit, order, onReorder }
}
