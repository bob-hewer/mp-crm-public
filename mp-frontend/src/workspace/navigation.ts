import { useLingui } from '@lingui/react'
import { IconAdjustments, IconFolderOpen, IconLink, type Icon } from '@tabler/icons-react'
import { z } from 'zod'
import type { ShellMenuGroup, ShellMenuItem } from '../ui/shell/ShellSidebar'
import { colorAccent } from '../ui/catalog-colors'
import { buildEntries, linkTarget, navigationDocument, type NavigationEntry } from './navigation-model'
import { objectIcons } from './object-icons'
import type { useWorkspacePreferences } from './preferences'
import type { CatalogItem } from './schema'

type Props = {
  preferences: ReturnType<typeof useWorkspacePreferences>
  items: CatalogItem[]
  current?: string
  go: (path: string) => void
  iconFor: (item: CatalogItem) => Icon
  label: string
  admin: boolean
}

const disclosures = z.record(z.string(), z.boolean())

export function useNavigation({ preferences, items, current, go, iconFor, label, admin }: Props) {
  const { i18n } = useLingui()
  const { read, save } = preferences
  const data = read.data
  const stored = data?.workspace.values.navigation
  const parsed = navigationDocument.safeParse(stored === undefined ? [] : stored)
  const entries = buildEntries(parsed.data ?? [], items)
  const folders = disclosures.safeParse(data?.personal.values.sidebarFolders ?? data?.workspace.values.sidebarFolders ?? {}).data ?? {}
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
  let group = { id: 'objects', label, items: [] as ShellMenuItem[] }
  function leaf(entry: NavigationEntry): ShellMenuItem[] {
    const nested = !!entry.parentId
    if (entry.kind === 'object') {
      const item = catalog.get(entry.objectKey)
      if (!item || entry.hidden) return []
      first ??= item
      return [{ id: item.object, nested, label: entry.label || item.pluralLabel || item.label || item.object,
        icon: iconFor(item), color: colorAccent(item.color), select: () => go('/' + item.object) }]
    }
    if (entry.kind !== 'link') return []
    const target = linkTarget(entry.target, allowed)
    if (!target) return []
    return [{ id: entry.id, nested, label: entry.label, icon: IconLink, select: () => {
      if (target.path !== undefined) go(target.path)
      else if (target.external?.startsWith('http')) window.open(target.external, '_blank', 'noopener,noreferrer')
      else if (target.external) location.assign(target.external)
    } }]
  }
  for (const entry of entries) {
    if (entry.parentId) continue
    if (entry.kind === 'section') {
      if (group.items.length) groups.push(group)
      group = { id: entry.id, label: entry.label, items: [] }
    } else if (entry.kind === 'folder') {
      const members = (children.get(entry.id) ?? []).flatMap(leaf)
      if (!members.length) continue
      const expanded = folders[entry.id] ?? members.some(item => item.id === current)
      group.items.push({
        id: entry.id, label: entry.label, icon: objectIcons.get(entry.icon) ?? IconFolderOpen, color: entry.color,
        expanded, disabled: save.isPending || read.isFetching,
        select: () => {
          if (!data || save.isPending || read.isFetching) return
          save.mutate({ base: data, layer: 'personal', patch: { sidebarFolders: { ...folders, [entry.id]: !expanded } } },
            { onError: () => { void read.refetch() } })
        },
      })
      if (expanded) group.items.push(...members)
    } else group.items.push(...leaf(entry))
  }
  if (group.items.length) groups.push(group)
  if (admin && data?.canManage) groups.push({ id: 'navigation', label: i18n._('settings.administration'), items: [
    { id: 'navigation', label: i18n._('navigation.title'), icon: IconAdjustments, select: () => go('/navigation') },
  ] })
  const error = save.isError && save.variables.patch.sidebarFolders ? i18n._('navigation.personalError') :
    !parsed.success && admin ? i18n._('navigation.invalid') : undefined
  return { groups, first, error }
}
