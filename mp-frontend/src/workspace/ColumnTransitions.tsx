import { Menu } from '@base-ui/react/menu'
import { IconArrowFork, IconCheck } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ActionSubmenu, type ActionMenuEntry } from '../ui/ActionMenu'
import { SettingsDialog } from '../ui/SettingsDialog'
import { Alert } from '../ui/feedback/Feedback'
import { menuItemClasses } from '../ui/ChoiceControls'
import { catalogOf, options } from './schema'
import { catalogWrite } from './catalog-updates'
import { publishColumn, useColumnPublication, type ColumnPublication } from './column-publication'
import { quiet, type Screen, useLabels, useSubject } from './runtime'

export type Destination = { key: string; label: string; allowed: boolean }

export function ColumnTransitions({ dark, destinations, change }: {
  dark: boolean; destinations: Destination[]; change: (key: string, allowed: boolean) => void
}) {
  const { i18n } = useLabels(dark)
  const items = destinations.map(({ key, label, allowed }) => ({
    id: key, content: <Menu.CheckboxItem className={menuItemClasses() + ' outline-none'} checked={allowed}
      onCheckedChange={checked => change(key, checked)} closeOnClick>
      <span className="grid size-4 shrink-0 place-items-center">
        <Menu.CheckboxItemIndicator><IconCheck aria-hidden size={16} /></Menu.CheckboxItemIndicator>
      </span>
      <span className="truncate">{label}</span>
    </Menu.CheckboxItem>,
  }))
  return items.length ? <ActionSubmenu dark={dark} label={i18n._('builder.editMoves')}
    icon={<IconArrowFork size={16} />} items={items} /> : null
}

export function toggleTarget(blocked: string[] = [], target: string, allowed: boolean) {
  const next = blocked.filter(key => key !== target)
  if (!allowed) next.push(target)
  return next
}

// Build the list only when the menu opens. A board can have a thousand
// options, so constructing all source/destination pairs on render is costly.
function FieldTransitions({ dark, from, targets, blocked, change }: {
  dark: boolean; from: string; targets: ReturnType<typeof options>; blocked: () => string[] | undefined
  change: (to: string, allowed: boolean) => void
}) {
  const excluded = new Set(blocked())
  const destinations = targets.filter(item => item.key !== from).map(({ key, label }) =>
    ({ key, label, allowed: !excluded.has(key) }))
  return <ColumnTransitions dark={dark} destinations={destinations} change={change} />
}

type Direction = { from: string; to: string; allowed: boolean; revision: string; field: string }

export function useFieldTransitions({ schema, csrfToken, dark }: Screen, field: string) {
  const { i18n, t, primary, problem } = useLabels(dark)
  const subject = useSubject()
  const client = useQueryClient()
  const { revision, kanban } = schema
  const input = schema.fields[field]
  const enabled = !!kanban?.manage && !!kanban.transitions && input?.type === 'enum' &&
    !schema.pipelines?.some(graph => graph.field === field)
  const { source, configured, preview } = useColumnPublication({
    schema, csrfToken, field, catalogId: input && catalogOf(input), enabled,
  })
  const [draft, select] = useState<Direction>()
  const close = () => select(undefined)
  const publish = useMutation({
    ...quiet, mutationKey: catalogWrite('options'),
    mutationFn: (reviewed: ColumnPublication) => publishColumn(csrfToken, revision, reviewed),
    onSuccess: () => {
      close()
      return Promise.all([
        client.invalidateQueries({ queryKey: ['crm', 'builder'], refetchType: 'none' }),
        client.invalidateQueries({ queryKey: ['crm', 'schema', subject] }),
        client.invalidateQueries({ queryKey: ['crm', 'catalog', subject] }),
      ])
    },
  })
  const targets = enabled && source.data && !source.isError ? options(input).filter(option => option.active) : []
  const keys = new Set(targets.map(item => item.key))
  function menu(from: string): ActionMenuEntry[] {
    if (keys.size < 2 || !keys.has(from)) return []
    return [{ id: 'transitions', content: <FieldTransitions dark={dark} from={from} targets={targets}
      blocked={() => configured(from).disabledTargets}
      change={(to, allowed) => {
        preview.reset()
        publish.reset()
        select({ field, from, to, allowed, revision })
      }} /> }]
  }
  const error = preview.error ?? publish.error
  const busy = preview.isPending || publish.isPending
  const stale = error instanceof RecordRequestError && [403, 409].includes(error.status)
  const name = (key: string) => targets.find(item => item.key === key)?.label ?? key
  const dialog = enabled && draft && draft.revision === revision && draft.field === field &&
    <SettingsDialog dark={dark} title={i18n._('builder.editMoves')} onClose={close} busy={busy} cancelLabel={t('cancel')}
      actions={stale ? <ButtonControl label={t('reload')} appearance={primary} onClick={() => {
        close()
        void client.invalidateQueries({ queryKey: ['crm'] })
      }} /> : preview.data ? <>
        <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} disabled={busy} onClick={() => preview.reset()} />
        <ButtonControl label={i18n._('builder.publish')} appearance={primary} disabled={busy}
          onClick={() => { if (preview.data) publish.mutate(preview.data) }} />
      </> : <ButtonControl label={i18n._('builder.preview')} appearance={primary} disabled={busy} onClick={() => {
        const blocked = toggleTarget(configured(draft.from).disabledTargets, draft.to, draft.allowed)
        preview.mutate({ key: draft.from, rules: { disabledTargets: blocked.length ? blocked : undefined } })
      }} />}>
      {preview.data && <h3 className="font-semibold">{i18n._('builder.review')}</h3>}
      <p>{name(draft.from)} → {name(draft.to)} · {i18n._(draft.allowed ? 'board.routeAllowed' : 'board.routeBlocked')}</p>
      {!!error && <Alert dark={dark} tone="error" title={problem(error)} />}
    </SettingsDialog>
  return { menu, dialog }
}
