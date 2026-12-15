import { IconCopy, IconUsers } from '@tabler/icons-react'
import { useMutation } from '@tanstack/react-query'
import { useContext, useState } from 'react'
import { z } from 'zod'
import { loginProblem } from '../iam-registration'
import { page, RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { TextareaControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Choice, TextEntry } from './BuilderFields'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useLabels } from './runtime'

type Props = Pick<Screen, 'dark' | 'csrfToken'>
const actions = ['invitation', 'reset', 'block', 'unlock'] as const
const issued = z.object({
  url: z.string().url(), expiresAt: z.iso.datetime(), login: z.string().optional(),
})

function checkedLink(raw: unknown, invitation: boolean, login: string) {
  const { data } = issued.safeParse(raw)
  if (!data || Date.parse(data.expiresAt) <= Date.now()) throw new RecordRequestError(502)
  const url = new URL(data.url)
  const expected = invitation ? 'invitationKey' : 'resetKey'
  const fragment = new URLSearchParams(url.hash.slice(1))
  if (url.origin !== location.origin || url.username || url.password || url.search ||
      url.pathname !== (invitation ? '/register' : '/reset-password') ||
      fragment.size !== 1 || !fragment.get(expected) || invitation && data.login !== login) {
    throw new RecordRequestError(502)
  }
  return data
}

function useAccountLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, a: (key: string) => ui.i18n._('accounts.' + key),
    action: { ...ui.action, size: 'md' } as const,
    primary: { ...ui.primary, size: 'md' } as const,
  }
}

export function Accounts(props: Props) {
  const { action, a } = useAccountLabels(props.dark)
  const [open, show] = useState(false)
  return <>
    <ButtonControl label={a('title')} appearance={action} leading={<IconUsers />} onClick={() => show(true)} />
    {open && <AccountDialog {...props} close={() => show(false)} />}
  </>
}

export function AccountDialog({ dark, csrfToken, close, selectedAccount }: Props & {
  close: () => void
  selectedAccount?: { id: string; name: string; login: string }
}) {
  const { t, i18n, a, primary, problem } = useAccountLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const [mode, choose] = useState<typeof actions[number]>(selectedAccount ? 'reset' : 'invitation')
  const [value, edit] = useState(selectedAccount?.login ?? '')
  const [target, select] = useState<{ id: string; name: string } | undefined>(selectedAccount)
  const [grant, show] = useState<z.infer<typeof issued>>()
  const [copy, copied] = useState<'copied' | 'copyFailed'>()
  const [completed, done] = useState(false)
  const [checked, check] = useState(false)
  const login = value.trim().toLowerCase()
  const invite = mode === 'invitation'
  const issue = selectedAccount ? undefined : login ? loginProblem(login, invite ? 'email' : 'either') : 'auth.required'
  const ready = invite || !!target
  const send = useMutation({
    ...quiet,
    // Returning void keeps one-time links out of the Query mutation cache.
    // The mounted dialog owns the only display copy.
    mutationFn: async () => {
      if (invite) {
        const response = await request('admin/iam/invitations', { method: 'POST', csrfToken, body: { login } })
        show(checkedLink(response, true, login))
        return
      }
      if (!target) {
        const body = { fields: ['name', 'login'], filter: { field: 'login', op: 'eq', value: login }, limit: 2, includeAvatar: false }
        const result = page.parse(await request('records/User/query', { method: 'POST', csrfToken, body }))
        const [row] = result.items
        if (result.items.length !== 1 || result.nextCursor || row.values.login !== login) {
          throw new RecordRequestError(404, 'account_not_found')
        }
        select({ id: row.id, name: typeof row.values.name === 'string' ? row.values.name : login })
        return
      }
      const path = 'admin/iam/accounts/' + target.id
      if (mode === 'unlock' || mode === 'block') {
        await request(path + '/block', { method: 'POST', csrfToken, body: { blocked: mode === 'block' } })
        done(true)
        return
      }
      const response = await request(path + '/password-reset', { method: 'POST', csrfToken })
      show(checkedLink(response, false, login))
    },
  })
  const error = send.error
  const message = error instanceof RecordRequestError && error.status === 409 && invite ? a('exists') :
    error instanceof RecordRequestError && error.code === 'account_not_found' ? a('missing') : problem(error)
  const button = !ready ? 'find' : invite ? 'create' : mode === 'reset' ? 'recover' : mode === 'block' ? 'confirmBlock' : 'confirm'
  const dismiss = () => { if (!send.isPending) close() }
  return <Modal title={a('title')} open onClose={dismiss}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <form className="grid w-md max-w-full gap-3 p-3" noValidate onSubmit={event => {
        event.preventDefault()
        check(true)
        if (!send.isPending && !issue && !grant && !completed) send.mutate()
      }}>
        <h2 className="font-semibold">{a('title')}</h2>
        {grant ? <>
          <Alert tone="success" dark={dark} title={a(invite ? 'created' : 'issued')} description={a('private')} />
          <CrmValue widthUnits="full" fieldType={invite ? 'email' : 'text'}
            label={i18n._(invite ? 'auth.email' : 'auth.login')} value={grant.login ?? login} />
          <CrmValue widthUnits="full" fieldType="datetime" label={a('expires')}
            value={new Intl.DateTimeFormat(i18n.locale, { timeZone, dateStyle: 'medium', timeStyle: 'long' }).format(new Date(grant.expiresAt))} />
          <CrmField standalone widthUnits="full" fieldType="long_text" label={a('link')} dark={dark}>
            {control => <TextareaControl {...control} readOnly value={grant.url} autoRows={5} />}
          </CrmField>
          {copy && <Alert tone={copy === 'copied' ? 'success' : 'error'} dark={dark} title={a(copy)} />}
        </> : completed ? <Alert tone="success" dark={dark} title={a(mode === 'block' ? 'blocked' : 'unlocked')} description={login} /> : <>
          {(!target || selectedAccount) && <Choice dark={dark} label={a('action')}
              items={selectedAccount ? actions.filter(key => key !== 'invitation') : actions}
              value={mode} disabled={send.isPending} display={a}
              change={key => {
                const next = actions.find(item => item === key)
                if (next) { choose(next); check(false); send.reset() }
              }} />}
          {!target ? <>
            {invite ? <CrmField standalone dark={dark} widthUnits="full" fieldType="email" label={i18n._('auth.email')}
              description={i18n._('auth.emailHint')} issue={checked && issue ? i18n._(issue) : undefined} disabled={send.isPending}>
              {control => <InputControl {...control} type="email" required value={value}
                onValueChange={text => { edit(text); send.reset() }} />}
            </CrmField> : <TextEntry dark={dark} label={i18n._('auth.login')} value={value} disabled={send.isPending}
              issue={checked && issue ? i18n._(issue) : undefined}
              change={text => { edit(text); send.reset() }} />}
          </> : <>
            <CrmValue widthUnits="full" fieldType="text" label={a('person')} value={target.name} />
            <CrmValue widthUnits="full" fieldType="text" label={i18n._('auth.login')} value={login} />
          </>}
          <p className="text-sm text-muted">{a(mode + 'Hint')}</p>
          {send.isError && <Alert tone="error" dark={dark} title={message} />}
        </>}
        <footer className="flex flex-wrap justify-end gap-2">
          {target && !selectedAccount && !grant && !completed && <ButtonControl appearance={dialogSecondary(dark)} label={t('back')}
            disabled={send.isPending} onClick={() => { select(undefined); send.reset() }} />}
          <ButtonControl appearance={dialogSecondary(dark)} label={t('close')} disabled={send.isPending} onClick={dismiss} />
          {grant ? <ButtonControl appearance={primary} leading={<IconCopy />} label={a('copy')} onClick={async () => {
            try { await navigator.clipboard.writeText(grant.url); copied('copied') }
            catch { copied('copyFailed') }
          }} /> : !completed && <ButtonControl type="submit" appearance={primary} label={a(button)} disabled={send.isPending} />}
        </footer>
      </form>
    </FieldSet>
  </Modal>
}
