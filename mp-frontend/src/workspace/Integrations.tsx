import { useMutation } from '@tanstack/react-query'
import { IconCopy, IconPlus, IconRefresh } from '@tabler/icons-react'
import { useContext, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { buttonTone } from '../ui/button-preview'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { RecordList } from '../ui/records/RecordList'
import { CheckboxControl, TextareaControl } from '../ui/ValueControls'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry } from './BuilderFields'
import { hook, hookPath, invalidName, keyInfo, keyPageSize, keyPath, useIntegrationDirectory, useSubscriptions } from './integration-directory'
import { Memberships, useIntegrationCatalog, useIntegrationLabels } from './Memberships'
import { PreferencesContext } from './preferences'
import { quiet, type Screen } from './runtime'

type Props = Pick<Screen, 'dark' | 'csrfToken'>
const scopes = ['records:read', 'records:write', 'storage:files:read', 'storage:files:write',
  'storage:backups:read', 'storage:backups:write', 'storage:logs:read', 'storage:logs:write']
const actions = ['create', 'update', 'delete', 'restore']
const issued = keyInfo.pick({ id: true, userId: true, scopes: true }).extend({ token: z.string().min(1) })
const subscribed = hook.extend({ secret: z.string().min(1) })
type Key = z.infer<typeof keyInfo>
type Dialog = { kind: 'create' } | { kind: 'memberships' | 'rotate' | 'revoke' | 'webhooks'; item: Key }
type Reveal = { kind: 'token' | 'secret'; value: string; keyId: string; userId: string }

export function Integrations(props: Props & { admin: boolean; canRead: boolean; canCreate: boolean; canManage: boolean }) {
  const { dark, admin, canRead, canCreate, canManage } = props
  const { text, i18n, t, action, primary, problem } = useIntegrationLabels(dark)
  const [dialog, show] = useState<Dialog>()
  const { term, type, select, search, offset, invalid, result } = useIntegrationDirectory(canRead)
  const { timeZone } = useContext(PreferencesContext)
  const date = new Intl.DateTimeFormat(i18n.locale, { timeZone, dateStyle: 'medium', timeStyle: 'short' })
  const close = () => show(undefined)
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="min-h-0 flex-1 overflow-auto shell-inset-x py-(--shell-gutter)" aria-label={text('title')}>
      <div className="mx-auto grid max-w-5xl min-w-0 grid-cols-1 gap-3">
        <header className="flex flex-wrap items-end gap-2">
          {canRead && <>
            <div className="min-w-0 flex-1 basis-56">
              <TextEntry dark={dark} label={text('search')} required={false} value={term} change={type}
                issue={invalid ? text('invalidName') : undefined} />
            </div>
            <ButtonControl label={t('reload')} iconOnly appearance={action} leading={<IconRefresh />}
              onClick={() => void result.refetch()} disabled={result.isFetching} />
          </>}
          {canCreate && (!canRead || result.isSuccess) && <ButtonControl label={text('create')} leading={<IconPlus />} appearance={primary}
            onClick={() => show({ kind: 'create' })} />}
        </header>
        {canRead && (result.isError ? <Alert tone="error" dark={dark} title={problem(result.error)} /> :
          result.isPending || term.trim() !== search ? !invalid && <ShellLoading>{t('loading')}</ShellLoading> : <>
            <RecordList readOnly label={text('title')} emptyLabel={text('empty')} data={result.data.items} rowId={item => item.id}>
              {item => <article className="grid min-w-0 flex-1 grid-cols-1 gap-3 whitespace-normal">
              <header className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold wrap-anywhere">{item.name}</h2>
                <span className="text-sm text-muted">{item.revokedAt ? text('revoked') + ' · ' + date.format(new Date(item.revokedAt)) :
                  text('active') + ' · ' + text('created') + ' ' + date.format(new Date(item.createdAt))}</span>
              </header>
              <p className="text-sm">{item.scopes.map(scope => scopes.includes(scope) ? text(scope) : scope).join(' · ') || text('emptyScopes')}</p>
              <div className="grid min-w-0 gap-2 md:grid-cols-2">
                <CrmValue fieldType="text" label={text('keyId')} widthUnits="full" value={item.id} />
                <CrmValue fieldType="text" label={text('userId')} widthUnits="full" value={item.userId} />
              </div>
              {!item.revokedAt && (admin || canManage) && <div className="flex flex-wrap items-center gap-2">
                {admin && <ButtonControl label={text('memberships')} appearance={action}
                  onClick={() => show({ kind: 'memberships', item })} />}
                {canManage && item.scopes.includes('records:read') && <ButtonControl label={text('webhooks')} appearance={action}
                  onClick={() => show({ kind: 'webhooks', item })} />}
                {canManage && <ButtonControl label={text('rotate')} appearance={action} onClick={() => show({ kind: 'rotate', item })} />}
                {canManage && <ButtonControl label={text('revoke')} appearance={{ ...action, tone: buttonTone(dark, 'red') }} onClick={() => show({ kind: 'revoke', item })} />}
              </div>}
              </article>}
            </RecordList>
            {(offset > 0 || result.data.more) && <footer className="flex justify-between gap-2">
              <ButtonControl label={t('back')} appearance={action} disabled={offset === 0}
                onClick={() => select({ search, offset: offset - keyPageSize })} />
              <ButtonControl label={t('forward')} appearance={action} disabled={!result.data.more}
                onClick={() => select({ search, offset: offset + keyPageSize })} />
            </footer>}
          </>)}
      </div>
      {dialog && (dialog.kind === 'create' ? canCreate : canRead && (dialog.kind === 'memberships' ? admin : canManage)) &&
        (dialog.kind === 'memberships' ? <Memberships {...props} id={dialog.item.userId} close={close} /> :
        dialog.kind === 'webhooks' ? <Webhooks {...props} item={dialog.item} close={close} /> :
          <KeyDialog {...props} dialog={dialog} close={close} reload={() => {
            if (!canRead) return
            if (dialog.kind === 'create' && (term || offset)) { type(''); select({ search: '', offset: 0 }) }
            else void result.refetch()
          }} />)}
    </section>
  </FieldSet>
}

function Choices({ dark, title, labels, items, values, change, disabled }: {
  dark: boolean; title: string; labels: (key: string) => string; items: string[]; values: string[]
  change: (values: string[]) => void; disabled: boolean
}) {
  const { action } = useIntegrationLabels(dark)
  return <fieldset className="grid grid-cols-1 gap-1 sm:grid-cols-2">
    <legend className="mb-1 font-semibold">{title}</legend>
    {items.map(key => <CheckboxControl key={key} appearance={action} label={labels(key)} checked={values.includes(key)} disabled={disabled}
      onCheckedChange={enabled => change(enabled ? [...values, key] : values.filter(value => key !== value))} />)}
  </fieldset>
}

function OneTimeValue({ dark, data, close }: { dark: boolean; data: Reveal; close: () => void }) {
  const { text, t, primary } = useIntegrationLabels(dark)
  const [copied, update] = useState<boolean>()
  return <>
    <Alert tone="warning" dark={dark} title={text('oneTime')} />
    <CrmValue widthUnits="full" fieldType="text" label={text('keyId')} value={data.keyId} />
    <CrmValue widthUnits="full" fieldType="text" label={text('userId')} value={data.userId} />
    <CrmField standalone widthUnits="full" fieldType="long_text" label={text(data.kind)} dark={dark}>
      {control => <TextareaControl {...control} readOnly value={data.value} autoRows={3} />}
    </CrmField>
    {copied !== undefined && <Alert tone={copied ? 'success' : 'error'} dark={dark} title={text(copied ? 'copied' : 'copyFailed')} />}
    <footer className="flex flex-wrap justify-end gap-2">
      <ButtonControl appearance={dialogSecondary(dark)} label={t('close')} onClick={close} />
      <ButtonControl appearance={primary} leading={<IconCopy />} label={text('copy')} onClick={async () => {
        try { await navigator.clipboard.writeText(data.value); update(true) }
        catch { update(false) }
      }} />
    </footer>
  </>
}

function KeyDialog({ dialog, dark, csrfToken, close, reload }: Props & { dialog: Dialog; close: () => void; reload: () => void }) {
  const { t, text, primary, problem } = useIntegrationLabels(dark)
  const [name, type] = useState('')
  const [permissions, change] = useState<string[]>([])
  const [reveal, display] = useState<Reveal>()
  const valid = dialog.kind !== 'create' || !!name.trim() && !invalidName(name.trim())
  const save = useMutation({
    ...quiet,
    // Keep one-time values exclusively in the mounted dialog. Neither the
    // mutation result nor the listings cache contains the grant.
    mutationFn: async () => {
      if (dialog.kind === 'revoke') {
        await request(keyPath + '/' + dialog.item.id, { method: 'DELETE', csrfToken })
        close()
      } else {
        const grant = issued.parse(await (dialog.kind === 'create'
          ? request(keyPath, { method: 'POST', csrfToken, body: { name: name.trim(), scopes: permissions } })
          : request(keyPath + '/' + dialog.item.id + '/rotate', { method: 'POST', csrfToken })))
        display({ kind: 'token', value: grant.token, keyId: grant.id, userId: grant.userId })
      }
    },
    onSettled: reload,
  })
  const dismiss = () => { if (!save.isPending) close() }
  const title = text(dialog.kind)
  return <Modal open onClose={dismiss} title={title}>
    <form className="grid w-[34rem] max-w-full grid-cols-1 gap-3 p-3" onSubmit={event => {
      event.preventDefault()
      if (valid && !reveal && !save.isPending) save.mutate()
    }}>
      <h2 className="font-semibold">{title}</h2>
      {reveal ? <OneTimeValue dark={dark} data={reveal} close={dismiss} /> : <>
        {dialog.kind === 'create' ? <>
          <TextEntry dark={dark} label={text('name')} value={name} change={type} disabled={save.isPending}
            issue={invalidName(name.trim()) ? text('invalidName') : undefined} />
          <Choices dark={dark} labels={text} items={scopes} values={permissions} title={text('scopes')} disabled={save.isPending}
            change={next => {
              if (next.includes('records:write') && !next.includes('records:read')) {
                next = permissions.includes('records:read') ? next.filter(key => key !== 'records:write') : ['records:read', ...next]
              }
              change(next)
            }} />
          {!permissions.length && <p className="text-sm text-muted">{text('emptyScopes')}</p>}
          <p className="text-sm text-muted">{text('scopesHint')}</p>
        </> : <Alert tone="warning" dark={dark} title={dialog.item.name} description={text(dialog.kind + 'Hint')} />}
        {save.isError && <Alert tone="error" dark={dark} title={save.error instanceof RecordRequestError && save.error.status === 400
          ? text('invalid') : problem(save.error)} />}
        <footer className="flex flex-wrap justify-end gap-2">
          <ButtonControl appearance={dialogSecondary(dark)} label={t('cancel')} disabled={save.isPending} onClick={dismiss} />
          <ButtonControl type="submit" appearance={dialog.kind === 'revoke' ? { ...primary, tone: buttonTone(dark, 'red') } : primary}
            disabled={!valid || save.isPending} label={text(dialog.kind === 'create' ? 'issue' : dialog.kind)} />
        </footer>
      </>}
    </form>
  </Modal>
}

function Webhooks({ dark, csrfToken, item, close }: Props & { item: Key; close: () => void }) {
  const { text, t, action, primary, problem } = useIntegrationLabels(dark)
  const [adding, add] = useState(false)
  const [remove, confirm] = useState<z.infer<typeof hook>>()
  const [endpoint, setAddress] = useState('')
  const [object, choose] = useState('')
  const [events, change] = useState<string[]>([])
  const [reveal, display] = useState<Reveal>()
  const catalog = useIntegrationCatalog()
  const choices = catalog.data?.items.filter(entry => entry.object !== 'User' && entry.actions.includes('read')) ?? []
  const result = useSubscriptions(item.id)
  const save = useMutation({
    ...quiet,
    mutationFn: async () => {
      if (remove) {
        await request(hookPath + '/' + remove.id, { method: 'DELETE', csrfToken })
        confirm(undefined)
        await result.refetch()
      } else {
        const grant = subscribed.parse(await request(hookPath, { method: 'POST', csrfToken,
          body: { keyId: item.id, endpoint: endpoint.trim(), object, actions: events } }))
        display({ kind: 'secret', value: grant.secret, keyId: item.id, userId: item.userId })
        setAddress('')
      }
    },
  })
  const dismiss = () => { if (!save.isPending) close() }
  const valid = choices.some(entry => entry.object === object) && events.length > 0 &&
    endpoint.trim().length <= 2048 && /^https:\/\/[a-z\d.-]+\.[a-z]+(?:\/[^\s?#]*)?$/.test(endpoint.trim())
  const actionName = (key: string) => text(key + 'Record')
  const error = result.error ?? save.error ?? catalog.error
  return <Modal open title={text('webhooks')} onClose={dismiss}>
    <div className="grid w-[34rem] max-w-full grid-cols-1 gap-3 p-3">
      <h2 className="font-semibold">{text('webhooks')} · {item.name}</h2>
      {reveal ? <OneTimeValue dark={dark} data={reveal} close={dismiss} /> : <>
        {error && <Alert dark={dark} tone="error" title={error instanceof RecordRequestError && [400, 409].includes(error.status)
          ? text(error.status === 409 ? 'duplicate' : 'invalid') : problem(error)} />}
        {remove ? <Alert tone="warning" dark={dark} title={remove.object + ' · ' + remove.origin} description={text('unsubscribeHint')} /> :
          adding ? <>
            <Choice dark={dark} label={text('object')} value={object} change={choose} disabled={save.isPending}
              items={choices.map(entry => entry.object)} display={key => choices.find(entry => entry.object === key)?.label || key} />
            <TextEntry dark={dark} label={text('endpoint')} description={text('urlHint')} value={endpoint}
              change={setAddress} disabled={save.isPending} />
            <Choices dark={dark} title={text('actions')} items={actions} labels={actionName}
              values={events} change={change} disabled={save.isPending} />
            <p className="text-sm text-muted">{text('webhookHint')}</p>
          </> : <>
            {result.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
            {result.data && <RecordList readOnly label={text('webhooks')} emptyLabel={text('emptyWebhooks')}
              data={result.data.items} rowId={entry => entry.id}>
              {entry => <div className="grid min-w-0 flex-1 gap-2 whitespace-normal wrap-anywhere">
                <p>{entry.origin}</p>
                <p>{entry.object} · {entry.actions.map(actionName).join(', ')}</p>
                <p className="text-sm text-muted">{entry.id}</p>
                <ButtonControl label={text('unsubscribe')} appearance={action} onClick={() => confirm(entry)} />
              </div>}
            </RecordList>}
          </>}
        <footer className="flex flex-wrap justify-end gap-2">
          <ButtonControl appearance={dialogSecondary(dark)} onClick={dismiss} label={t('close')} disabled={save.isPending} />
          {adding || remove ? <>
            <ButtonControl appearance={dialogSecondary(dark)} label={t('cancel')} disabled={save.isPending}
              onClick={() => { add(false); confirm(undefined); save.reset() }} />
            <ButtonControl appearance={primary} label={text(remove ? 'unsubscribe' : 'newWebhook')}
              disabled={save.isPending || !remove && !valid} onClick={() => save.mutate()} />
          </> : <ButtonControl appearance={primary} label={text('newWebhook')}
            disabled={!choices.length || !result.isSuccess || result.data.items.length >= 64} onClick={() => add(true)} />}
        </footer>
      </>}
    </div>
  </Modal>
}
