import { IconEye, IconEyeOff } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { useSettingsDraft } from './AutosaveNavigation'
import { imageVariant } from '../record-images'
import { SettingsDialog } from '../ui/SettingsDialog'
import { RecordImage } from '../ui/RecordImage'
import { useSettingTarget } from './setting-target'
import { useInputLabels } from './input-labels'
import { IAMError, renameProfile, revokeSessions, type BrowserSession } from '../iam'
import { nameProblem, passwordProblem } from '../iam-registration'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { TextEntry } from './BuilderFields'
import { quiet, type useAccount, useLabels } from './runtime'

type Props = { dark: boolean; account: ReturnType<typeof useAccount>; session: BrowserSession }

function PasswordEntry({ dark, current, issue }: { dark: boolean; current?: boolean; issue?: string }) {
  const { i18n } = useLabels(dark)
  const [visible, show] = useState(false)
  return <CrmField dark={dark} standalone required widthUnits="full" fieldType="password"
    label={i18n._(current ? 'settings.current' : 'auth.newPassword')}
    description={current ? undefined : i18n._('auth.passwordRules')} issue={issue && i18n._(issue)}>
    {control => <InputControl {...control} name={current ? 'currentPassword' : 'newPassword'} required
      type={visible ? 'text' : 'password'} autoComplete={current ? 'current-password' : 'new-password'}
      trailingAction={{
        label: i18n._(visible ? 'auth.hidePassword' : 'auth.showPassword'),
        icon: visible ? <IconEyeOff /> : <IconEye />, onClick: () => show(old => !old), focusInput: true,
      }} />}
  </CrmField>
}

const avatarImage = z.object({ id: z.guid(), image: z.object({ small: imageVariant }).passthrough() })
const avatar = z.object({ value: avatarImage.nullable() })

const avatarPath = 'profile/avatar'
const avatarKey = (subjectId: string) => ['web', 'profile-avatar', subjectId] as const

export function useProfileAvatar(subjectId: string, enabled = true) {
  return useQuery({
    ...quiet, queryKey: avatarKey(subjectId), enabled, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => avatar.parse(await request(avatarPath, { method: 'GET' }, signal)),
  })
}

function ProfileAvatar({ session, dark }: Pick<Props, 'session' | 'dark'>) {
  const { t, i18n, action, problem } = useLabels(dark)
  const { t: field } = useInputLabels()
  const { csrfToken, subjectId } = session
  const client = useQueryClient()
  const read = useProfileAvatar(subjectId)
  const save = useMutation({
    ...quiet,
    mutationFn: async (file: File | null) => {
      if (!file) return request(avatarPath, { method: 'DELETE', csrfToken })
      const query = new URLSearchParams({ field: '$avatar', name: file.name })
      const receipt = z.object({ id: z.guid(), value: avatarImage }).parse(await request('attachments?' + query,
        { method: 'POST', csrfToken, body: file }))
      if (receipt.value.id !== receipt.id) throw new Error('Invalid image receipt')
      return request(avatarPath, { method: 'PUT', csrfToken, body: receipt.value })
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: avatarKey(subjectId) })
      await client.invalidateQueries({ queryKey: ['crm'] })
    },
  })
  return <section className="grid justify-items-start gap-1">
    <RecordImage mode="avatar" dark={dark} label={i18n._('settings.avatar')}
      t={id => id === 'removeImage' ? i18n._('settings.removeAvatar') : field(id)}
      value={null} storedAvatar={read.data?.value?.image.small} disabled={read.isFetching || !read.data || save.isPending}
      onValueChange={file => save.mutate(file)} />
    {(save.isError || read.isError) && <>
      <Alert dark={dark} tone="error" title={problem(save.error ?? read.error)} />
      <ButtonControl label={t('reload')} appearance={{ ...action, size: 'md' }} disabled={read.isFetching}
        onClick={() => { save.reset(); void read.refetch() }} />
    </>}
  </section>
}

function useSessionCredentials(dark: boolean, csrfToken: string) {
  const { i18n, t, action, primary } = useLabels(dark)
  const label = (id: string) => i18n._('settings.' + id)
  const button = { ...action, size: 'md' } as const
  const save = { ...primary, size: 'md' } as const
  const client = useQueryClient()
  const [passwordEntered, markPassword] = useState(false)
  const [issue, check] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  // Passwords remain in the form until submission and never enter the mutation cache.
  async function endSessions(form?: HTMLFormElement) {
    if (busy) return
    const values = form && new FormData(form)
    const passwords = values && {
      currentPassword: String(values.get('currentPassword') ?? ''), newPassword: String(values.get('newPassword') ?? ''),
    }
    const problem = passwords && passwordProblem(passwords.newPassword)
    check(problem)
    if (problem) return
    setBusy(true)
    setFailure(undefined)
    try {
      await revokeSessions(csrfToken, passwords)
      form?.reset()
      markPassword(false)
      await client.resetQueries({ queryKey: ['web', 'iam', 'auth'] })
    } catch (error) {
      if (error instanceof IAMError && [401, 403].includes(error.status)) {
        await client.invalidateQueries({ queryKey: ['web', 'iam', 'auth'] })
      }
      setFailure(error instanceof IAMError && passwords && error.status === 401 ? label('invalidPassword') : t('error'))
    } finally { setBusy(false) }
  }
  function form(onCancel: () => void) {
    return <form className="grid gap-2"
      onInput={event => markPassword([...event.currentTarget.querySelectorAll('input')].some(item => !!item.value))}
      onSubmit={event => { event.preventDefault(); event.stopPropagation(); void endSessions(event.currentTarget) }}>
      <PasswordEntry dark={dark} current />
      <PasswordEntry dark={dark} issue={issue} />
      <p className="text-sm text-muted">{label('passwordNotice')}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={button} disabled={busy}
          onClick={() => { onCancel(); markPassword(false); check(undefined); setFailure(undefined) }} />
        <ButtonControl label={i18n._('auth.savePassword')} type="submit" appearance={save} disabled={busy} />
      </div>
    </form>
  }
  return { form, passwordEntered, busy, failure, endSessions }
}

export function PasswordDialog({ dark, csrfToken, close }: { dark: boolean; csrfToken: string; close: () => void }) {
  const { i18n } = useLabels(dark)
  const { form, passwordEntered, busy, failure } = useSessionCredentials(dark, csrfToken)
  return <SettingsDialog dark={dark} title={i18n._('identity.changePassword')} onClose={close} dirty={passwordEntered} busy={busy}>
    {form(close)}
    {failure && <Alert dark={dark} tone="error" title={failure} />}
  </SettingsDialog>
}

export function Profile({ dark, account, session }: Props) {
  const { i18n, t, action, primary } = useLabels(dark)
  const target = useSettingTarget()
  const label = (id: string) => i18n._('settings.' + id)
  const button = { ...action, size: 'md' } as const
  const save = { ...primary, size: 'md' } as const
  const { csrfToken, subjectId } = session
  const client = useQueryClient()
  const { data, isFetching, refetch } = account.profile
  const [edit, setEdit] = useState<{ name: string; original: string }>()
  const [change, setChange] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const { form, passwordEntered, busy, failure, endSessions } = useSessionCredentials(dark, csrfToken)
  const update = useMutation({
    ...quiet,
    mutationFn: ({ name, version }: { name: string; version: number }) => renameProfile(csrfToken, subjectId, version, name),
    onSuccess: value => {
      client.setQueryData<typeof value>(['web', 'profile', subjectId], current =>
        current && current.version > value.version ? current : value)
      setEdit(undefined)
    },
    onError: error => {
      if (error instanceof IAMError && [401, 403].includes(error.status)) {
        void client.invalidateQueries({ queryKey: ['web', 'iam', 'auth'] })
      }
    },
  })
  useSettingsDraft(passwordEntered || !!edit && edit.name !== data?.name, busy || update.isPending)
  if (account.failed) return <div className="p-4">
    <Alert dark={dark} tone="error" title={i18n._('auth.profileFailed')} />
    <ButtonControl label={t('reload')} appearance={button} disabled={isFetching} onClick={() => void refetch()} />
  </div>
  if (!data) return <ShellLoading>{t('loading')}</ShellLoading>
  const problem = edit && nameProblem(edit.name)
  const conflict = update.error instanceof IAMError && update.error.status === 409 ||
    !update.isPending && edit && edit.original !== data.name && edit.name !== data.name
  return <div className="min-h-0 flex-1 overflow-auto p-4">
    <div className="grid max-w-xl gap-5">
      <div ref={target('avatar')}><ProfileAvatar dark={dark} session={session} /></div>
      <form className="grid gap-2" onSubmit={event => {
        event.preventDefault()
        if (edit && !problem && !update.isPending && !conflict) update.mutate({ name: edit.name, version: data.version })
      }}>
        <div ref={target('name')}><TextEntry dark={dark} label={i18n._('auth.name')} value={edit?.name ?? data.name}
          disabled={update.isPending || conflict} issue={problem && i18n._(problem)}
          change={name => { setEdit(name === data.name ? undefined : { name, original: edit?.original ?? data.name }); update.reset() }} /></div>
        <div ref={target('login')}><CrmValue widthUnits="full" fieldType="text" label={i18n._('auth.login')} value={data.login} /></div>
        {data.email && <div ref={target('email')}><CrmValue widthUnits="full" fieldType="email" label={i18n._('auth.email')} value={data.email} /></div>}
        {update.isSuccess && update.data.version === data.version && <Alert dark={dark} tone="success" title={label('saved')} />}
        {(update.isError || conflict) && <Alert dark={dark} tone="error" title={t(conflict ? 'conflict' : 'error')} />}
        <div className="flex justify-end gap-2">
          {conflict && <ButtonControl label={t('reload')} appearance={button} disabled={isFetching}
            onClick={async () => { if ((await refetch()).isSuccess) { setEdit(undefined); update.reset() } }} />}
          <ButtonControl type="submit" label={label('save')} appearance={save}
            disabled={conflict || !edit || !!problem || edit.name === data.name || update.isPending} />
        </div>
      </form>
      <section ref={target('security')} className="grid gap-2" aria-labelledby="profile-security">
        <h2 id="profile-security" className="font-semibold">{label('security')}</h2>
        {change ? <div ref={target('change')}>{form(() => setChange(false))}</div> : <div className="flex flex-wrap gap-2">
          <ButtonControl ref={target('change')} label={label('change')} appearance={button} disabled={busy} onClick={() => setChange(true)} />
          <ButtonControl ref={target('revoke')} label={label('revoke')} appearance={button} disabled={busy} onClick={() => setConfirm(true)} />
        </div>}
        {failure && <Alert dark={dark} tone="error" title={failure} />}
        <MessageDialog open={confirm} dark={dark} size="md" tone="warning" title={label('revokeCheck')}
          onClose={() => setConfirm(false)} cancelLabel={t('cancel')}
          confirm={{ label: label('revoke'), onClick: () => { setConfirm(false); void endSessions() } }} />
      </section>
    </div>
  </div>
}
