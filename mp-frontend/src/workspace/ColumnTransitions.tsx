import { Menu } from '@base-ui/react/menu'
import { IconArrowFork, IconCheck, IconSettings } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ActionSubmenu, type ActionMenuEntry } from '../ui/ActionMenu'
import { SettingsDialog } from '../ui/SettingsDialog'
import { Alert } from '../ui/feedback/Feedback'
import { menuItemClasses } from '../ui/ChoiceControls'
import { catalogOf, options } from './schema'
import { canConfigureColumns, canEditColumnRules, ColumnConditions, type ColumnRules } from './ColumnRules'
import { catalogWrite } from './catalog-updates'
import { invalidateColumnQueries, publishColumn, useColumnPublication, type ColumnPublication } from './column-publication'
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

type ColumnDraft = { from: string; revision: string; field: string } &
  ({ to: string; allowed: boolean } | { rules?: ColumnRules })

export function useFieldTransitions({ schema, csrfToken, dark }: Screen, field: string) {
  const { i18n, t, primary, problem } = useLabels(dark)
  const subject = useSubject()
  const client = useQueryClient()
  const { revision, kanban } = schema
  const input = schema.fields[field]
  const enabled = canConfigureColumns(schema) && input?.type === 'enum' &&
    !schema.pipelines?.some(graph => graph.field === field)
  const { source, configured, preview } = useColumnPublication({
    schema, csrfToken, field, catalogId: input && catalogOf(input), enabled,
  })
  const [draft, select] = useState<ColumnDraft>()
  const close = () => select(undefined)
  const publish = useMutation({
    ...quiet, mutationKey: catalogWrite('options'),
    mutationFn: (reviewed: ColumnPublication) => publishColumn(csrfToken, revision, reviewed),
    onSuccess: () => {
      close()
      return invalidateColumnQueries(client, subject)
    },
  })
  const targets = enabled && source.data && !source.isError ? options(input).filter(option => option.active) : []
  const keys = new Set(targets.map(item => item.key))
  function start(draft: ColumnDraft) {
    preview.reset()
    publish.reset()
    select(draft)
  }
  function menu(from: string, editsOptions = false): ActionMenuEntry[] {
    if (!keys.has(from)) return []
    const items: ActionMenuEntry[] = []
    if (!editsOptions && canEditColumnRules(schema)) items.push({
      id: 'settings', label: i18n._('board.columnSettings'), icon: <IconSettings size={16} />,
      onClick: () => start({ field, from, revision }),
    })
    if (keys.size > 1 && kanban?.transitions) items.push({ id: 'transitions',
      content: <FieldTransitions dark={dark} from={from} targets={targets} blocked={() => configured(from).disabledTargets}
        change={(to, allowed) => start({ field, from, to, allowed, revision })} />,
    })
    return items
  }
  function inspect(draft: ColumnDraft) {
    const key = draft.from
    if ('to' in draft) {
      const blocked = toggleTarget(configured(key).disabledTargets, draft.to, draft.allowed)
      preview.mutate({ key, rules: { disabledTargets: blocked.length ? blocked : undefined } })
    } else if (draft.rules) preview.mutate({ key, rules: draft.rules })
  }
  const error = preview.error ?? publish.error
  const busy = preview.isPending || publish.isPending
  const stale = error instanceof RecordRequestError && [403, 409].includes(error.status)
  const name = (key: string) => targets.find(item => item.key === key)?.label ?? key
  const dirty = !!draft && ('to' in draft || !!draft.rules)
  const dialog = enabled && draft && draft.revision === revision && draft.field === field &&
    <SettingsDialog dark={dark} title={i18n._('to' in draft ? 'builder.editMoves' : 'board.columnSettings')}
      onClose={close} busy={busy} dirty={dirty} actions={<>
      <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={busy} onClick={close} />
      {stale ? <ButtonControl label={t('reload')} appearance={primary} onClick={() => {
        close()
        void client.invalidateQueries({ queryKey: ['crm'] })
      }} /> : preview.data ? <>
        <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} disabled={busy} onClick={() => preview.reset()} />
        <ButtonControl label={i18n._('builder.publish')} appearance={primary} disabled={busy}
          onClick={() => { if (preview.data) publish.mutate(preview.data) }} />
      </> : <ButtonControl label={i18n._('builder.preview')} appearance={primary} disabled={busy || !dirty}
        onClick={() => inspect(draft)} />}
    </>}>
      {preview.data && <h3 className="font-semibold">{i18n._('builder.review')}</h3>}
      {'to' in draft ? <p>{name(draft.from)} → {name(draft.to)} · {i18n._(draft.allowed ? 'board.routeAllowed' : 'board.routeBlocked')}</p> :
        <fieldset className="grid min-w-0 gap-3" disabled={!!preview.data}>
          <h3 className="font-semibold">{name(draft.from)}</h3>
          <ColumnConditions schema={schema} dark={dark} csrfToken={csrfToken} value={draft.rules ?? configured(draft.from)}
            change={rules => { if (!busy && !preview.data) select({ ...draft, rules }) }} />
        </fieldset>}
      {!!error && <Alert dark={dark} tone="error" title={problem(error)} />}
    </SettingsDialog>
  const required = (key: string) => kanban?.entryRequired && keys.has(key) ? configured(key).required : undefined
  return { menu, dialog, required }
}
