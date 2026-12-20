import { IconCopy, IconShield, IconUserCog, IconUsersGroup } from '@tabler/icons-react'
import { lazy, Suspense, useState } from 'react'
import type { RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import type { Command } from '../ui/ActionMenu'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { AccountDialog } from './Accounts'
import { Memberships } from './Memberships'
import { RoleCopyDialog, validRoleKey } from './RoleCopyDialog'
import { type Screen, useLabels, useSubject } from './runtime'

const RolePermissions = lazy(async () => ({ default: (await import('./IdentityPermissions')).RolePermissions }))

export type IdentityAccess = { admin: boolean; canReadRoles?: boolean }
type Target =
  | { type: 'members'; id: string; owner: 'User' | 'Group' | 'Role' }
  | { type: 'copy'; title: string; key: string }
  | { type: 'permissions'; id: string; title: string; key: string }
  | { type: 'account'; id: string; name: string; login: string }

// A table may project fewer fields than a card. Only offer commands whose
// target can be identified from the authorized projection in this context.
export function useIdentityActions({ schema, dark, csrfToken }: Omit<Screen, 'schema'> & { schema?: Screen['schema'] }, access?: IdentityAccess) {
  const { i18n, t } = useLabels(dark)
  const [target, show] = useState<Target>()
  const subject = useSubject()
  const object = schema?.object
  const admin = access?.admin === true
  const canInspect = admin || access?.canReadRoles
  function commands({ id, values }: RecordRow): Command[] {
    if (!canInspect || (object !== 'User' && object !== 'Group' && object !== 'Role')) return []
    const { name, key, login } = values
    const title = typeof name === 'string' && name || id
    const items: Command[] = [{
      id: 'members', label: i18n._(object === 'User' ? 'integrations.memberships' : 'identity.' + object),
      icon: <IconUsersGroup />, onClick: () => show({ type: 'members', id, owner: object }),
    }]
    if (object === 'Role' && validRoleKey(key)) {
      items.push({ id: 'permissions', label: i18n._('identity.permissions'),
        icon: <IconShield />, onClick: () => show({ type: 'permissions', id, title, key }) })
      if (admin) items.push({ id: 'copyRole', label: i18n._('identity.copyRole'),
        icon: <IconCopy />, onClick: () => show({ type: 'copy', title, key }) })
    }
    if (admin && object === 'User' && (!values.userType || values.userType === 'user') && subject !== id && typeof login === 'string' && login.trim()) {
      items.push({ id: 'account', label: i18n._('accounts.title'),
        icon: <IconUserCog />, onClick: () => show({ type: 'account', id, name: title, login }) })
    }
    return items
  }
  const props = { dark, csrfToken, close: () => show(undefined) }
  const dialog = canInspect && schema && target && <>
    {target.type === 'members' && <Memberships {...props} id={target.id} owner={target.owner} readOnly={!admin} />}
    {target.type === 'account' && admin && target.id !== subject && <AccountDialog {...props} selectedAccount={target} />}
    {target.type === 'copy' && admin && <RoleCopyDialog {...props} source={target} revision={schema.revision}
      open={(id, key, title) => show({ type: 'permissions', id, key, title })} />}
    {target.type === 'permissions' && <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
      <RolePermissions {...props} key={String(admin)} id={target.id} title={target.title} roleKey={target.key} readOnly={!admin} />
    </Suspense>}
  </>
  return { commands, dialog }
}

export function IdentityActions(props: Screen & IdentityAccess & { row?: RecordRow; disabled: boolean }) {
  const { action } = useLabels(props.dark)
  const { commands, dialog } = useIdentityActions(props, props)
  return <>
    {props.row && commands(props.row).map(({ id, label, icon, onClick }) => <ButtonControl key={id} iconOnly
      disabled={props.disabled} appearance={{ ...action, size: 'md' }} label={label} leading={icon} onClick={onClick} />)}
    {dialog}
  </>
}
