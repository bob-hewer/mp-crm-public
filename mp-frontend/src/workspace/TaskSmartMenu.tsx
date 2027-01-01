import { IconFilter, IconTag } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { z } from 'zod'
import { ActionMenu } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { useCardChoiceLabels } from '../ui/card/card-choice-messages'
import { colorAccent } from '../ui/ColorIconField'
import { tagLabel } from '../ui/catalog-model'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { ShellMenuGroup } from '../ui/shell/ShellSidebar'
import type { WorkspacePreferences } from './record-view-settings'
import { schemaQuery, useLabels, useSubject } from './runtime'
import { smartPresets, useSavedViews } from './saved-views'
import { useTagCatalog } from './tag-catalog'
import { TaskTagDialog, type TagEdit } from './TaskTagDialog'
import type { useTaskLists } from './task-lists'
import { useTaskFilterWrites } from './useTaskFilters'
import { useWorkspaceState } from './workspace-state'

// A factory scope is evaluated by the server against the caller and its
// clock. Saved predicates and tag keys start from every authorized task.
export type TaskSmartSelection = { id: string; label: string; scope: string; filter?: object }

type Props = {
  enabled: boolean; scope?: string; dark: boolean; csrfToken: string; admin: boolean
  go: (path: string) => void; preferences: WorkspacePreferences; builtins: ReturnType<typeof useTaskLists>['filters']
}

function useDisclosure(name: string) {
  const [expanded, set] = useWorkspaceState('tasks.menu.' + name, z.boolean(), true)
  return { expanded, toggle: () => set(previous => !previous) }
}

export function useTaskSmartMenu({ enabled, scope, dark, go, admin, csrfToken, preferences, builtins }: Props) {
  const { t, i18n, action } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useCardChoiceLabels(locale)
  const [edit, setEdit] = useState<TagEdit>()
  const [manage, setManage] = useState<string>()
  const schema = useQuery({ ...schemaQuery(useSubject(), 'Task', locale), enabled })
  const views = useSavedViews('Task', enabled && schema.isSuccess)
  const writes = useTaskFilterWrites({ csrfToken, schema: schema.data, catalog: views,
    delegate: preferences.read.data?.adminActions?.sharedFilters?.includes('update') === true })
  const field = schema.isSuccess && schema.data.tagField
  const readable = !!field && !!schema.data.fields[field]?.attributes.length
  const tags = useTagCatalog(enabled && readable)
  const filters = useMemo(() => enabled && schema.isSuccess && views.isSuccess ?
    smartPresets(schema.data, views.data.items, false).map(item => ({
      id: 'filter-' + item.id, label: item.name, scope: 'all', filter: item.filter, view: item.id,
    })) : [], [enabled, schema.data, schema.isSuccess, views.data, views.isSuccess])
  const options = useMemo(() => enabled && field && readable && tags.isSuccess ? tags.data.items.map(item => ({
    item, id: 'tag-' + item.key, label: tagLabel(item, locale), color: colorAccent(item.color),
    scope: 'all', filter: { field, op: 'contains', value: item.key },
  })) : [], [enabled, field, readable, tags.isSuccess, tags.data, locale])
  function actions(name: string, open: () => void) {
    const label = t('more') + ' · ' + name
    return <ActionMenu appearance={action} label={label} ellipsis trigger={<MoreButton ghost aria-label={label} compact />}
      items={[{ id: 'edit', label: t('edit'), onClick: open }]} />
  }
  const source = tags.isSuccess && readable && admin ? tags.data : undefined
  const editable = new Set(views.data?.items.filter(item => item.smartFilter && item.editable &&
    (item.scope === 'shared' ? writes.shared : writes.personal)).map(item => item.id))
  const groups: ShellMenuGroup[] = [
    { id: 'tasks-smart', label: t('smartFilters'), disclosure: useDisclosure('filters'),
      add: views.isSuccess && (writes.personal || writes.shared) ? { label: t('addSmartFilter'), onClick: () => setManage('new') } : undefined,
      items: filters.map(({ id, label, view }) => ({ id, label, icon: IconFilter, select: () => go('/tasks/' + id),
        actions: editable.has(view) && actions(label, () => setManage(view)) })) },
    { id: 'tasks-tags', label: i18n._('tasks.field.tags'), disclosure: useDisclosure('tags'),
      add: source ? { label: labels('addTag'), onClick: () => setEdit({ source }) } : undefined,
      items: options.map(({ id, label, color, item }) => ({ id, label, color, icon: IconTag, select: () => go('/tasks/' + id),
        actions: source && actions(label, () => setEdit({ source, item })) })) },
  ]
  // Resolve the route before mounting any tab. Never query the fallback
  // "all" scope without its predicate while permissions or choices reload.
  const tag = scope?.startsWith('tag-')
  const requested = tag || scope?.startsWith('filter-')
  const factory = builtins.filter(item => item.id !== 'inbox').map(item => ({ ...item, scope: item.id }))
  const selections: TaskSmartSelection[] = tag ? options : requested ? filters : factory
  const selected = selections.find(item => item.id === scope)
  const pending = schema.isPending || schema.isSuccess && (tag ? readable && tags.isPending : views.isPending)
  const blocked = requested && !selected ? pending ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
    <Alert tone="error" dark={dark} title={t('missingFilter')} /> : undefined
  const dialog = source && edit ? <TaskTagDialog edit={edit} dark={dark} csrfToken={csrfToken} close={() => setEdit(undefined)} /> :
    manage && writes.dialog(() => setManage(undefined), { dark, manage, active: [], apply: () => setManage(undefined) })
  return { groups, blocked, selected, dialog }
}
