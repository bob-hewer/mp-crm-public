import { useMutation } from '@tanstack/react-query'
import { IconFilter } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { SettingsDialog, SettingsDialogActions } from '../ui/SettingsDialog'
import { FilterPanel } from './Filter'
import { useLabels, type Screen } from './runtime'
import { useViewWrite, type ViewTarget, type Views } from './saved-views'
import { useWorkspaceStorage } from './workspace-state'

type Props = Screen & { source: ViewTarget; required?: boolean; busy: boolean }

function useFilterWrite(object: string, csrfToken: string) {
  const { write, reload } = useViewWrite(object, csrfToken)
  return useMutation({
    mutationFn: ({ source, filter }: { source: ViewTarget; filter?: object }) => write({ ...source, filter }),
    onError: error => {
      if (error instanceof RecordRequestError && error.status === 409) void reload()
    },
  })
}

// Resolve a legacy reference only until this tab owns a snapshot. A saved
// definition with no filter is an explicit clear, even with inherited settings.
export function useBuiltinFilter(screen: Screen, views: Views, key: string | undefined, name: string, reference?: string) {
  const { mutate, isPending, variables, error } = useFilterWrite(screen.schema.object, screen.csrfToken)
  const stored = key ? views.items.find(item => item.builtin === key) : undefined
  const legacy = key && !stored && reference && !views.unavailable?.includes(key) ? reference : undefined
  // If the initial copy fails, refuse a different revision on retry.
  // Keep just the version alongside tab navigation, never the conditions.
  const storage = useWorkspaceStorage()
  const slot = 'records.' + screen.schema.object + '.legacy.' + key + '.' + reference
  const attempted = useRef(new Map<string, number>())
  const version = attempted.current.get(slot) ?? (legacy ? storage.read(slot, z.int()) : undefined)
  const previous = legacy ? views.items.find(view => view.id === legacy && !view.builtin && !view.taskBoard && view.filter &&
    (version === undefined || version === view.version)) : undefined
  useEffect(() => {
    if (stored && reference) storage.write(slot, undefined)
    if (!key || !previous || attempted.current.has(slot)) return
    attempted.current.set(slot, previous.version)
    storage.write(slot, previous.version)
    if (views.canCreatePersonal) mutate({ source: { name, scope: 'personal', builtin: key }, filter: previous.filter })
  }, [key, previous, views.canCreatePersonal, name, mutate, slot, storage, stored, reference])
  const source: ViewTarget = stored ?? { name, scope: 'personal', builtin: key, filter: previous?.filter }
  return { source, stored, legacy, previous, missing: !!legacy && !previous,
    busy: isPending && variables.source.builtin === key, error: variables?.source.builtin === key && !stored && error }
}

export function ViewFilterButton(props: Props) {
  const { t } = useLabels(props.dark)
  const [open, show] = useState(false)
  const active = !!props.source.filter
  return <div>
    <ButtonControl label={t('viewFilter')} leading={<IconFilter />} aria-pressed={active} disabled={props.busy}
      appearance={{ ...dialogSecondary(props.dark), tone: active ? 'accent' : 'content' }} onClick={() => show(true)} />
    {open && <ViewFilter {...props} close={() => show(false)} />}
  </div>
}

export function ViewFilter({ source, busy, required, close, ...screen }: Props & { close: () => void }) {
  const { dark, csrfToken, schema } = screen
  const { t, primary, problem } = useLabels(dark)
  const [opened] = useState(source)
  const [draft, edit] = useState<{ filter?: object }>()
  const stale = source.id !== opened.id || source.version !== opened.version || source.builtin !== opened.builtin || source.taskBoard !== opened.taskBoard
  const save = useFilterWrite(schema.object, csrfToken)
  const disabled = busy || stale || save.isPending
  function apply(filter?: object) {
    if (!disabled && (filter || !required)) save.mutate({ source: opened, filter }, { onSuccess: close })
  }
  return <SettingsDialog wide dark={dark} title={t('viewFilter')} onClose={close} busy={save.isPending} dirty={!!draft}
    onSave={stale ? undefined : () => apply(draft?.filter)} saveDisabled={disabled || !draft?.filter}>
    <p className="text-sm text-muted">{t('viewFilterHint')}</p>
    {stale ? <Alert tone="warning" dark={dark} title={t('conflict')} /> :
      save.isError && <Alert tone="error" dark={dark} title={problem(save.error)} />}
    <FilterPanel {...screen} value={opened.filter} onApply={apply} onClose={close} readOnly={save.isPending || stale}
      onEdit={(_, filter) => edit({ filter })}
      actions={filter => <SettingsDialogActions>
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={save.isPending} onClick={close} />
        {!required && <ButtonControl label={t('clear')} appearance={dialogSecondary(dark)} disabled={disabled}
          onClick={() => apply()} />}
        <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} disabled={disabled || !filter}
          onClick={() => filter && apply(filter)} />
      </SettingsDialogActions>} />
  </SettingsDialog>
}
