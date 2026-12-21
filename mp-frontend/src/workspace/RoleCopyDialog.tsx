import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { SettingsDialog } from '../ui/SettingsDialog'
import { Alert } from '../ui/feedback/Feedback'
import { TextEntry, useBuilderLabels } from './BuilderFields'
import { quiet } from './runtime'

export function validRoleKey(key: unknown): key is string {
  return typeof key === 'string' && key.length <= 128 && /^[a-z][A-Za-z0-9]*(_[a-z][A-Za-z0-9]*)*$/.test(key) &&
    !['actions', 'grants', 'ownerField', 'groupField'].includes(key)
}

export function RoleCopyDialog({ dark, csrfToken, source, revision, close, open }: {
  dark: boolean
  csrfToken: string
  source: { key: string; title: string }
  revision: string
  close: () => void
  open: (id: string, key: string, name: string) => void
}) {
  const { t, i18n, primary, problem } = useBuilderLabels(dark)
  const client = useQueryClient()
  const [name, rename] = useState('')
  const [key, change] = useState('')
  const roleKey = key.trim()
  const title = name.trim()
  const copy = useMutation({
    ...quiet,
    mutationFn: async () => z.object({ id: z.guid() }).parse(await request('admin/acl/roles/' + source.key + '/copy', {
      method: 'POST', csrfToken, body: { revision, name: title, key: roleKey },
    })),
    onSuccess: ({ id }) => {
      open(id, roleKey, title)
      void client.invalidateQueries({ queryKey: ['crm'] })
    },
    onError: error => {
      if (error instanceof RecordRequestError && error.code === 'acl_conflict') {
        void client.invalidateQueries({ queryKey: ['crm'] })
      }
    },
  })
  const text = (label: string) => i18n._('identity.' + label)
  const invalid = !!roleKey && !validRoleKey(roleKey)
  const taken = roleKey === source.key || roleKey === 'general' ||
    copy.error instanceof RecordRequestError && copy.error.code === 'role_key_taken'
  const ready = !!title && !!roleKey && !invalid && !taken
  const submit = () => { if (ready) copy.mutate() }
  return <SettingsDialog dark={dark} title={text('copyRole') + ' · ' + source.title} onClose={close}
    dirty={!!name || !!key} busy={copy.isPending} cancelLabel={t('cancel')}
    onSubmit={submit} onSave={submit} saveDisabled={!ready}
    actions={<ButtonControl appearance={primary} type="submit" label={text('createCopy')} disabled={!ready} />}>
    <p className="text-sm text-muted">{text('copyRoleHint')}</p>
    <TextEntry dark={dark} label={text('name')} value={name} change={rename} />
    <TextEntry dark={dark} label={text('key')} value={key} change={value => { change(value); copy.reset() }}
      issue={taken ? text('roleKeyTaken') : invalid ? text('roleKeyHint') : undefined} />
    {copy.isError && !taken && <Alert dark={dark} tone="error"
      title={copy.error instanceof RecordRequestError && copy.error.status === 400 ? text('invalidCopy') : problem(copy.error)} />}
  </SettingsDialog>
}
