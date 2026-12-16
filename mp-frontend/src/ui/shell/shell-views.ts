import { useMemo, useState } from 'react'
import { z } from 'zod'
import { lineLayouts } from '../records/RecordLine'
import type { ObjectKey } from './search-data'
import { hasSchedule, sectionOf } from './shell-labels'

export const previewUsers = ['contact1', 'contact2', 'contact3'] as const
export type PreviewUser = typeof previewUsers[number]
export const administrator = previewUsers[0]
const viewKinds = ['table', 'list', 'kanban', 'calendar'] as const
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
  hierarchical: z.boolean().default(false),
  showDone: z.boolean().default(true),
})
export type ShellView = z.infer<typeof definition>
const saved = z.object({
  views: z.array(definition),
  selected: z.record(z.string(), z.string()),
  tabOrders: z.record(z.string(), z.array(z.string())).optional(),
})
type Library = z.infer<typeof saved>
const storageKey = 'mp-crm.storybook.views.v1'

// Demo identities and recipients are confined to the shell story. The API has
// separate capabilities and does not expose a recipient list for personal views.
export function newView(object: ObjectKey, owner: PreviewUser, kind: ShellView['kind'], id: string): ShellView {
  return {
    id, object, owner, kind, scope: 'personal', recipients: [],
    group: kind === 'kanban' ? 'stage' : 'none', sort: [], filter: '',
    layout: 'twoLines', hierarchical: kind === 'list' && sectionOf(object) === 'tasks', showDone: true,
  }
}

export function changeKind(view: ShellView, kind: ShellView['kind']): ShellView {
  if (kind === view.kind) return view
  return { ...view, kind, group: kind === 'kanban' ? 'stage' : 'none' }
}

export function availableKinds(object: ObjectKey) {
  return viewKinds.filter(kind => kind !== 'calendar' || hasSchedule(object))
}

export function availableViews(library: Library, object: ObjectKey, viewer: PreviewUser) {
  const kinds = availableKinds(object)
  const local = library.views.filter(view => view.object === object && kinds.includes(view.kind))
  const defaults = kinds.map(kind => {
    const id = viewer + '-' + kind
    return local.find(view => view.id === id) ?? newView(object, viewer, kind, id)
  })
  const tabs = [...defaults, ...local.filter(view => !defaults.includes(view)
    && (view.owner === viewer || view.scope === 'shared' || view.recipients.includes(viewer)))]
  const key = object + '/' + viewer
  const savedOrder = library.tabOrders?.[key]
  if (savedOrder) {
    // Rank only accessible tabs. Stable sorting appends new tabs in their original order.
    const positions = new Map(savedOrder.map((id, index) => [id, index]))
    const rank = (tab: ShellView) => positions.get(tab.id) ?? savedOrder.length
    tabs.sort((a, b) => rank(a) - rank(b))
  }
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
  function persist(next: Library) {
    setLibrary(next)
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      // Retain the selection and all changes for the mounted story.
    }
  }

  function select(id: string, views = library.views) {
    setTemporary(undefined)
    persist({ ...library, views, selected: { ...library.selected, [key]: id } })
  }

  function moveTab(id: string, index: number) {
    const from = tabs.findIndex(tab => tab.id === id)
    if (from < 0 || from === index || !Number.isInteger(index) || index < 0 || index >= tabs.length) return
    const ids = tabs.map(tab => tab.id)
    ids.splice(from, 1)
    ids.splice(index, 0, id)
    persist({
      ...library,
      selected: { ...library.selected, [key]: active.id },
      tabOrders: { ...library.tabOrders, [key]: ids },
    })
  }

  function clearOrder() {
    if (!order) return
    setOrders(previous => {
      const next = { ...previous }
      delete next[orderKey]
      return next
    })
  }

  function store(view: ShellView) {
    if (view.owner !== viewer || (view.scope === 'shared' && viewer !== administrator)) return
    const exists = library.views.some(item => item.object === object && item.id === view.id)
    const views = exists
      ? library.views.map(item => item.object === object && item.id === view.id ? view : item)
      : [...library.views, view]
    select(view.id, views)
  }

  function save(view: ShellView) {
    if (view.id === active.id && (view.sort.length || view.kind !== active.kind)) clearOrder()
    store(view)
  }

  // Renaming must preserve both the saved sort and the viewer's manual order.
  function rename(name?: string) {
    store({ ...active, name })
  }

  function onSort(sort: ShellView['sort']) {
    if (canEdit) save({ ...active, sort })
    else {
      clearOrder()
      setTemporary({ key, id: active.id, sort })
    }
  }

  const sort = temporary?.key === key && temporary.id === active.id ? temporary.sort : order ? [] : active.sort
  const view = sort === active.sort ? active : { ...active, sort }
  const custom = canEdit && !viewKinds.some(kind => active.id === viewer + '-' + kind)
  const canPublish = custom && viewer === administrator
  const remove = custom
    ? () => select(tabs[0].id === active.id ? tabs[1].id : tabs[0].id,
      library.views.filter(item => item.id !== active.id || item.object !== object))
    : undefined
  return { tabs, view, select, moveTab, save, rename, remove, onSort, canEdit, canPublish, order, onReorder }
}
