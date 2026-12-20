import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { queryRecords, RecordRequestError, request, type RecordProjection } from '../records'
import { readRelationMembers, relationCandidate } from '../relations'
import { EditableRelationCollection } from '../ui/RelationControl'
import { RelationNavigation, useReferenceOptions, useRelationSearch } from './RecordRelation'
import { useInputLabels } from './input-labels'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { SwitchControl } from '../ui/ValueControls'
import { AccountDialog } from './Accounts'
import { PasswordDialog } from './Profile'
import { quiet, type Screen, useLabels, useSubject } from './runtime'
import { refreshQueries } from './workspace-updates'

type Props = Pick<Screen, 'dark' | 'csrfToken'> & { admin: boolean; row: RecordProjection; disabled?: boolean }
const grant = z.object({ administrator: z.boolean(), aclRevision: z.int().positive() })

function AdministratorField({ dark, csrfToken, row, disabled }: Props) {
  const { t, i18n, problem, action } = useLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const name = typeof row.values.name === 'string' && row.values.name.trim() || row.id
  const path = 'admin/iam/accounts/' + row.id + '/administrator'
  const [pending, ask] = useState<z.infer<typeof grant>>()
  const current = useQuery({
    ...quiet, queryKey: ['crm', 'administrator', subject, row.id],
    queryFn: async ({ signal }) => grant.parse(await request(path, { method: 'GET' }, signal)),
  })
  const save = useMutation({
    ...quiet,
    mutationFn: (body: z.infer<typeof grant>) => request(path, { method: 'PUT', csrfToken, body }),
    onSettled: async () => {
      ask(undefined)
      await refreshQueries(client, ['crm', 'administrator'], ['web', 'workspace'], ['crm', 'catalog'], ['crm', 'rights'])
    },
  })
  const error = current.error ?? save.error
  const label = (key: string) => i18n._('identity.' + key)
  return <>
    {current.isSuccess && <CrmField standalone dark={dark} label={label('administrator')} fieldType="boolean"
      disabled={disabled || current.isFetching || save.isPending}>
      {control => <SwitchControl {...control} hideLabel checked={current.data.administrator}
        onCheckedChange={administrator => { save.reset(); ask({ ...current.data, administrator }) }} />}
    </CrmField>}
    {error && <Alert tone="error" dark={dark} title={error instanceof RecordRequestError && error.code === 'last_administrator'
      ? label('lastAdministrator') : problem(error)} />}
    {current.isError && <ButtonControl appearance={action} label={t('retry')} disabled={current.isFetching}
      onClick={() => void current.refetch()} />}
    {pending && <MessageDialog open dark={dark} tone="warning" busy={save.isPending}
      title={label(pending.administrator ? 'appointAdministrator' : 'removeAdministrator') + ' · ' + name}
      description={label(pending.administrator ? 'appointHint' : 'removeHint')}
      onClose={() => ask(undefined)} cancelLabel={t('cancel')}
      confirm={{ label: label(pending.administrator ? 'appointAdministrator' : 'removeAdministrator'),
        onClick: () => { if (!disabled && !save.isPending) save.mutate(pending) } }} />}
  </>
}

export function UserAccess(props: Props) {
  const { admin, row, dark, csrfToken, disabled } = props
  const subject = useSubject()
  const { action, i18n } = useLabels(dark)
  const [open, show] = useState(false)
  const { name, login, userType } = row.values
  const own = row.id === subject
  if (!own && (!admin || userType !== 'user')) return null
  const account = typeof login === 'string' && login.trim()
    ? { id: row.id, login, name: typeof name === 'string' && name || login } : undefined
  return <FieldSet layout="linear" usage="admin">
    {admin && <AdministratorField {...props} />}
    {(own || account) && <>
      <div><ButtonControl appearance={{ ...action, size: 'md' }} label={i18n._(own ? 'identity.changePassword' : 'identity.resetPassword')}
        disabled={disabled} onClick={() => show(true)} /></div>
      {open && <FieldSet layout="tile">
        {own ? <PasswordDialog dark={dark} csrfToken={csrfToken} close={() => show(false)} /> :
          account && <AccountDialog dark={dark} csrfToken={csrfToken} selectedAccount={account} resetOnly close={() => show(false)} />}
      </FieldSet>}
    </>}
  </FieldSet>
}

// The User projection contains direct links only. Select readable owners
// and let the server validate the physical users fields in one graph.
export function UserMembership({ dark, csrfToken, row, caption, name, disabled, onOpen }: Pick<Screen, 'dark' | 'csrfToken'> & {
  row: RecordProjection; name: 'roles' | 'groups'; caption: string; disabled?: boolean
  onOpen?: (object: string, id: string) => void
}) {
  const subject = useSubject()
  const { t } = useInputLabels()
  const { onSearch, search } = useRelationSearch()
  const target = name === 'roles' ? 'Role' : 'Group'
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'memberships', 'candidates', subject, target, search?.text],
    enabled: !!search && !disabled,
    queryFn: ({ signal }) => queryRecords(target, { fields: ['name'], search: search?.text.trim() || undefined,
      limit: 100, includeAvatar: false, includeCover: false }, csrfToken, signal),
  })
  const options = useReferenceOptions([target], false, result.isError)
  const fallback = t('recordLabel')
  const values = readRelationMembers(row, name, 'many', fallback)
  if (!values) return null
  const records = result.data?.items.map(item => relationCandidate(item, 'name', fallback)) ?? []
  return <CrmField dark={dark} fieldType="relation_many" label={caption} disabled={disabled}>
    {control => <RelationNavigation onOpen={onOpen}>
      <EditableRelationCollection {...control} {...options} records={records} onSearch={onSearch} presentation="tags"
        removeLabel={t('remove')} initialValues={values} target={target} field={name} fallback={fallback} />
    </RelationNavigation>}
  </CrmField>
}
