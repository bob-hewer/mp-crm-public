import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useState } from 'react'
import { EditCancelled } from '../compare-edit'
import { saveAccess } from './save-access'
import { useAccessConflict } from './useAccessConflict'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ChangesDialog, SettingsDialogActions } from '../ui/SettingsDialog'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useBuilderLabels } from './BuilderFields'
import { AccessMatrix } from './AccessMatrix'
import { useRoleOptions } from './builder-access'
import { policy, type FieldSummary, type ObjectSummary, type Policy } from './builder-model'
import type { AccessDraft } from './access-levels'
import { quiet, useSubject } from './runtime'

export type AccessSource = {
  item: ObjectSummary; revision: string; onPublished: (key: string) => void | Promise<void>
}
export type AccessSave = { save: (done: () => void) => void }
type Props = AccessSource & {
  dark: boolean; csrfToken: string; field?: FieldSummary
  onDirty: (dirty: boolean) => void; onSaving: (pending: boolean) => void
  onCommand: (command?: AccessSave) => void
}

export function Permissions({ dark, csrfToken, item, revision, field, onPublished, onDirty, onSaving, onCommand }: Props) {
  const { t, b, primary, action, problem } = useBuilderLabels(dark)
  const subject = useSubject()
  const client = useQueryClient()
  const path = 'admin/acl/' + item.key
  const acl = useQuery({
    ...quiet, staleTime: Infinity, queryKey: ['crm', 'builder', 'acl', subject, item.key, revision],
    queryFn: async ({ signal }) => policy.parse(await request(path, { method: 'GET' }, signal)),
  })
  const { roles, names } = useRoleOptions(csrfToken)
  // Keep both the grants and their field metadata pinned to the original
  // revision during a refresh. A full replacement cannot be rebased silently.
  const [changes, setDraft] = useState<{ base: Policy; item: ObjectSummary; field?: FieldSummary; draft: AccessDraft }>()
  const [prompt, ask] = useState<'cancel' | 'reload'>()
  const base = changes?.base ?? acl.data
  const draft = changes ? { ...changes.base, grants: changes.draft.grants } : base
  const { review, dialog } = useAccessConflict(dark, [changes?.item ?? item], names)
  const current = (row: Policy) => ({ definition: {}, policies: { [item.key]: row.grants } })
  const save = useMutation({
    ...quiet,
    onMutate: () => onSaving(true),
    mutationFn: (body: Policy) => saveAccess({
      base: base!, draft: current(body), current, review,
      read: async () => policy.parse(await request(path, { method: 'GET' })),
      write: (row, next) => request(path, { method: 'PUT', csrfToken, body: { ...row, grants: next.policies[item.key] } }),
    }),
    onSuccess: async () => {
      await onPublished(item.key)
      setDraft(undefined)
      onDirty(false)
    },
    onSettled: () => onSaving(false),
  })
  const changed = base && (base.revision !== revision || acl.data && base.revision !== acl.data.revision)
  const removed = field && !item.fields?.some(entry => entry.key === field.key && entry.grantActions?.includes('read'))
  const conflict = changed && removed || save.error instanceof RecordRequestError && save.error.status === 409
  const { mutate, isPending } = save
  // The owner can leave the tab or close its dialog only after this
  // independent policy write succeeds, including any conflict review.
  useLayoutEffect(() => {
    if (!changes || conflict || isPending) return
    onCommand({ save: done => mutate({ ...changes.base, grants: changes.draft.grants }, { onSuccess: done }) })
    return () => onCommand(undefined)
  }, [changes, conflict, isPending, mutate, onCommand])
  function change(next: AccessDraft) {
    if (!base || save.isPending) return
    const dirty = JSON.stringify(next.grants) !== JSON.stringify(base.grants)
    setDraft(dirty ? { base, item: changes?.item ?? item, field: changes?.field ?? field, draft: next } : undefined)
    onDirty(dirty)
  }
  function reload() {
    setDraft(undefined)
    onDirty(false)
    save.reset()
    void client.invalidateQueries({ queryKey: ['crm', 'builder'] })
    void roles.refetch()
  }
  const error = !save.isPending && (changed || save.isError && !(save.error instanceof EditCancelled) || acl.isError) && <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={changed || conflict ? t('conflict') : problem(save.error ?? acl.error)} />
    <div><ButtonControl appearance={action} label={t('reload')} onClick={() => changes ? ask('reload') : reload()} /></div>
  </div>
  if (!base || !draft || !changes && changed) return error || <ShellLoading>{t('loading')}</ShellLoading>
  const choices = new Set([base.defaultRoleId, ...Object.keys(names)])
  return <section className="grid min-w-0 gap-4">
    <fieldset className="grid min-w-0 gap-4" disabled={save.isPending}>
      <AccessMatrix dark={dark} heading={b('pickRole')} emptyLabel={b('noRoles')} field={changes?.field ?? field} rows={[...choices].map(role => ({
        key: role, role, object: item.key, item: changes?.item ?? item, policy: draft, baseline: changes?.draft.baseline ?? base.grants,
        name: names[role] ?? b('role'), change: (base.protectedRoleIds ?? []).includes(role) ? undefined : change,
      }))} />
      {roles.hasNextPage && <div><ButtonControl label={b('moreRoles')} appearance={action} disabled={roles.isFetching}
        onClick={() => void roles.fetchNextPage()} /></div>}
      {roles.isError && <div className="flex items-center gap-2">
        <Alert dark={dark} tone="warning" title={b('roleLoadFailed')} />
        <ButtonControl appearance={action} label={t('retry')} onClick={() => void roles.refetch()} />
      </div>}
    </fieldset>
    {error}
    {dialog}
    {prompt && <ChangesDialog dark={dark} onClose={() => ask(undefined)} onDiscard={reload}
      onSave={prompt === 'cancel' && !conflict ? () => save.mutate(draft) : undefined} busy={isPending} />}
    <SettingsDialogActions>
      <div className="flex flex-wrap justify-end gap-2">
        {!field && <ButtonControl appearance={action} label={t('cancel')} onClick={() => ask('cancel')}
          disabled={!changes || save.isPending} />}
        <ButtonControl appearance={primary} label={b('save')} onClick={() => save.mutate(draft)}
          disabled={!changes || save.isPending || !!conflict} />
      </div>
    </SettingsDialogActions>
  </section>
}
