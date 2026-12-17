import { IconFolderOpen, IconLink, IconMinus, type Icon } from '@tabler/icons-react'
import { replaceEqualDeep } from '@tanstack/react-query'
import { createElement, useEffect, useState } from 'react'
import { z } from 'zod'
import type { ShellMenuGroup, ShellMenuItem } from '../ui/shell/ShellSidebar'
import { colorAccent } from '../ui/catalog-colors'
import { RecordRequestError } from '../records'
import { NavigationActions, NavigationEditor, type NamedEntry } from './Navigation'
import { buildEntries, linkTarget, moveEntry, navigationDocument, type NavigationEntry } from './navigation-model'
import { catalogGlyph } from '../ui/CatalogIcon'
import { useDraftGuard } from '../unsaved'
import type { useWorkspacePreferences, WorkspaceSnapshot } from './preferences'
import { useLabels } from './runtime'
import type { CatalogItem } from './schema'

type Props = {
  preferences: ReturnType<typeof useWorkspacePreferences>
  items: CatalogItem[]
  current?: string
  go: (path: string) => void
  iconFor: (item: CatalogItem) => Icon
  label: string
  enabled: boolean
  dark: boolean
  expand: () => void
}

type Draft = {
  base: WorkspaceSnapshot
  rows: NavigationEntry[]
  change?: 'edit' | 'reset'
  folders: Record<string, boolean>
  edit?: { row: NamedEntry; before?: string }
}
function parseNavigation(data?: WorkspaceSnapshot) {
  const stored = data?.workspace.values.navigation
  return navigationDocument.safeParse(stored === undefined ? [] : stored)
}

const disclosures = z.record(z.string(), z.boolean())

export function useNavigation({ preferences, items, current, go, iconFor, label, enabled, dark, expand }: Props) {
  const { i18n, t, problem } = useLabels(dark)
  const { read, save } = preferences
  const data = read.data
  const manage = enabled && data?.canManage
  const parsed = parseNavigation(data)
  const [copy, update] = useState<Draft>()
  const [failure, fail] = useState<Error>()
  const conflict = failure instanceof RecordRequestError && failure.status === 409
  const draft = data?.canManage ? copy : undefined
  const editing = draft?.edit
  const rows = buildEntries(draft?.rows ?? parsed.data ?? [], items)
  // Place the provisional row in the projection only. Escape can discard it
  // without changing an earlier pending edit or resetting the stored order.
  const creating = editing && !rows.some(row => row.id === editing.row.id)
  const entries = creating
    ? moveEntry([...rows, editing.row], editing.row.id, editing.row.parentId, editing.before) : rows
  const folders = disclosures.safeParse(data?.personal.values.sidebarFolders ?? data?.workspace.values.sidebarFolders ?? {}).data ?? {}
  const [saving, setSaving] = useState(false)
  const disabled = saving || save.isPending || read.isFetching
  const resetOnly = !!draft && !draft.change && !parseNavigation(draft.base).success
  useEffect(() => {
    if (data && !data.canManage) update(undefined)
  }, [data])
  useEffect(() => {
    // The local inputs unmount with the sidebar. Never leave a provisional
    // link blocking Save after its folder closes or the user changes module.
    if (editing && !enabled) update(previous => previous && { ...previous, edit: undefined })
  }, [enabled, editing])
  useDraftGuard(!!draft?.change || !!editing)

  function start(base = data) {
    if (!base?.canManage) return
    const source = parseNavigation(base)
    fail(undefined)
    update({ base, rows: source.data ?? [], folders: {} })
    expand()
  }
  function change(rows: NavigationEntry[], reset = false) {
    update(previous => {
      if (!previous) return
      const original = parseNavigation(previous.base)
      const baseline = buildEntries(original.data ?? [], items)
      const unchanged = reset ? previous.base.workspace.values.navigation === undefined :
        original.success && replaceEqualDeep(baseline, rows) === baseline
      return { ...previous, rows, edit: undefined, change: unchanged ? undefined : reset ? 'reset' : 'edit' }
    })
  }
  function disclose(id: string, value: boolean) {
    update(previous => previous && { ...previous,
      edit: !value && previous.edit?.row.parentId === id ? undefined : previous.edit,
      folders: { ...previous.folders, [id]: value },
    })
  }
  function place(id: string, parent: string | null, before?: string) {
    const next = moveEntry(entries, id, parent, before)
    if (next === entries) return
    change(next)
    if (parent) disclose(parent, true)
  }
  function edit(row: NamedEntry, before?: string) {
    update(previous => previous && { ...previous, edit: { row, before } })
  }
  function editor(id: string) {
    if (editing?.row.id !== id) return
    return createElement(NavigationEditor, { key: id, row: editing.row, items, finish(next) {
      const changed = next && (creating || next.label !== editing.row.label ||
        next.kind === 'link' && editing.row.kind === 'link' && next.target !== editing.row.target)
      if (next && changed) change(entries.map(row => row.id === id ? next : row))
      else update(previous => previous && { ...previous, edit: undefined })
    } })
  }
  const commands = manage || draft ? {
    editing: !!draft, disabled, setSaving, canSave: !conflict && editing?.row.kind !== 'link',
    start: () => start(),
    cancel() { update(undefined); fail(undefined) },
    async save() {
      if (!draft?.change) return true
      try {
        const base = await save.mutateAsync({ base: draft.base, layer: 'workspace',
          patch: { navigation: draft.change === 'reset' ? undefined : draft.rows } })
        // A card write can still fail. A retry must not publish the menu twice.
        update({ base, rows: draft.rows, folders: draft.folders })
        fail(undefined)
        return true
      } catch (error) {
        fail(error as Error)
        return false
      }
    },
  } : undefined
  function actions(id: string) {
    if (!draft || editing?.row.id === id || resetOnly && id !== 'objects') return
    return createElement(NavigationActions, { dark, rows, items, id, change, edit, resetOnly,
      reset: () => change(buildEntries([], items), true), disabled, openFolder: key => disclose(key, true) })
  }
  const catalog = new Map(items.filter(item => item.navigation).map(item => [item.object, item]))
  const allowed = new Set(catalog.keys())
  const children = new Map<string, NavigationEntry[]>()
  for (const item of entries) {
    if (!item.parentId) continue
    const peers = children.get(item.parentId) ?? []
    peers.push(item)
    children.set(item.parentId, peers)
  }
  const groups: ShellMenuGroup[] = []
  let first: CatalogItem | undefined
  function section(id: string, title: string) {
    return { id, label: title, items: [] as ShellMenuItem[], actions: actions(id), editor: editor(id),
      fixed: id === 'objects', place: draft && !disabled && !resetOnly && !editing ? place : undefined }
  }
  let group = section('objects', label)
  function leaf(entry: NavigationEntry): ShellMenuItem[] {
    const common = { nested: !!entry.parentId, parentId: entry.parentId, layoutId: entry.id, actions: actions(entry.id), editor: editor(entry.id) }
    if (entry.kind === 'object') {
      const item = catalog.get(entry.objectKey)
      if (!item || entry.hidden) return []
      first ??= item
      return [{ ...common, id: item.object, label: entry.label || item.pluralLabel || item.label || item.object,
        icon: iconFor(item), color: colorAccent(item.color), select: () => go('/' + item.object) }]
    }
    if (entry.kind === 'separator') return [{ ...common, id: entry.id, separator: true,
      label: i18n._('navigation.separator'), icon: IconMinus, select: () => {} }]
    if (entry.kind !== 'link') return []
    const target = linkTarget(entry.target, allowed)
    if (!target && !common.editor) return []
    return [{ ...common, id: entry.id, label: entry.label, icon: IconLink, select: () => {
      if (!target) return
      if (target.path !== undefined) go(target.path)
      else if (target.external?.startsWith('http')) window.open(target.external, '_blank', 'noopener,noreferrer')
      else if (target.external) location.assign(target.external)
    } }]
  }
  function finish() {
    if (manage || group.items.some(item => !item.separator)) groups.push(group)
  }
  for (const entry of entries) {
    if (entry.parentId) continue
    if (entry.kind === 'section') {
      finish()
      group = section(entry.id, entry.label)
    } else if (entry.kind === 'folder') {
      const members = (children.get(entry.id) ?? []).flatMap(leaf)
      if (!manage && !members.some(row => !row.separator)) continue
      const expanded = draft?.folders[entry.id] ?? folders[entry.id] ?? members.some(item => item.id === current)
      group.items.push({
        id: entry.id, layoutId: entry.id, actions: actions(entry.id), label: entry.label,
        editor: editor(entry.id),
        icon: catalogGlyph(entry.icon) ?? IconFolderOpen, color: colorAccent(entry.color),
        iconAction: draft && !resetOnly ? {
          label: i18n._('builder.icon') + ' · ' + entry.label, value: entry.icon,
          select: value => change(rows.map(row => row.id === entry.id ? { ...entry, icon: value ?? 'folder-open' } : row)),
        } : undefined,
        expanded, disabled,
        select: () => {
          if (!data || disabled) return
          if (draft) return disclose(entry.id, !expanded)
          save.mutate({ base: data, layer: 'personal', patch: { sidebarFolders: { ...folders, [entry.id]: !expanded } } },
            { onError: () => { void read.refetch() } })
        },
      })
      if (expanded) group.items.push(...members)
    } else group.items.push(...leaf(entry))
  }
  finish()
  const error = draft && failure ? conflict ? t('conflict') : problem(failure) :
    save.isError && save.variables.patch.sidebarFolders ? i18n._('navigation.personalError') :
    (draft ? resetOnly : !parsed.success && manage) ? i18n._('navigation.invalid') : undefined
  const reload = draft && conflict ? async () => {
    const result = await read.refetch()
    if (result.isSuccess) start(result.data)
  } : undefined
  return { groups, first, error, commands, reload }
}
