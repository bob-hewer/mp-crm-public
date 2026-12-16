import { IconShield, IconUserCog, IconUsersGroup } from '@tabler/icons-react'
import { lazy, Suspense, useState } from 'react'
import type { RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { AccountDialog } from './Accounts'
import { Memberships } from './Memberships'
import { type Screen, useLabels, useSubject } from './runtime'

const RolePermissions = lazy(async () => ({ default: (await import('./IdentityPermissions')).RolePermissions }))

export function IdentityActions({ schema, row, dark, csrfToken, disabled, admin, canReadRoles }: Screen & {
  row: RecordRow; disabled: boolean; admin: boolean; canReadRoles?: boolean
}) {
  const { action, i18n, t } = useLabels(dark)
  const [dialog, show] = useState<'members' | 'permissions' | 'account'>()
  const subject = useSubject()
  const { object } = schema
  if (!admin && !canReadRoles) return null
  if (object !== 'User' && object !== 'Group' && object !== 'Role') return null
  const { name, key, login } = row.values
  const title = typeof name === 'string' && name || row.id
  const account = admin && object === 'User' && subject !== row.id && typeof login === 'string' && login.trim()
    ? { id: row.id, name: title, login } : undefined
  const roleKey = object === 'Role' && typeof key === 'string' && key.length <= 128 &&
    /^[a-z][A-Za-z0-9]*(_[a-z][A-Za-z0-9]*)*$/.test(key) ? key : undefined
  const props = { dark, csrfToken, close: () => show(undefined) }
  const button = { iconOnly: true, disabled, appearance: { ...action, size: 'md' } } as const
  return <>
    <ButtonControl {...button} label={i18n._(object === 'User' ? 'integrations.memberships' : 'identity.' + object)}
      leading={<IconUsersGroup />} onClick={() => show('members')} />
    {roleKey && <ButtonControl {...button} label={i18n._('identity.permissions')}
      leading={<IconShield />} onClick={() => show('permissions')} />}
    {account && <ButtonControl {...button} label={i18n._('accounts.title')}
      leading={<IconUserCog />} onClick={() => show('account')} />}
    {dialog === 'members' && <Memberships {...props} id={row.id} owner={object} readOnly={!admin} />}
    {dialog === 'account' && account && <AccountDialog {...props} selectedAccount={account} />}
    {dialog === 'permissions' && roleKey && <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
      <RolePermissions {...props} key={String(admin)} id={row.id} title={title} roleKey={roleKey} readOnly={!admin} />
    </Suspense>}
  </>
}
