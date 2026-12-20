import { useMutation } from '@tanstack/react-query'
import { IconCopy, IconPlus, IconRefresh } from '@tabler/icons-react'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { buttonTone } from '../ui/button-preview'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { SettingsDialog } from '../ui/SettingsDialog'
import { RecordList } from '../ui/records/RecordList'
import { CheckboxControl, TextareaControl } from '../ui/ValueControls'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry } from './BuilderFields'
import { hook, hookPath, invalidName, keyInfo, keyPageSize, keyPath, useIntegrationDirectory, useSubscriptions } from './integration-directory'
import { ListQueries, useLocalSearch } from './local-search'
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
type Reveal = { value: string; keyId: string } & (
  { kind: 'token'; userId: string } | { kind: 'secret'; userId?: string }
)

export function Integrations(props: Props & {
  outgoing?: boolean; admin: boolean; canRead: boolean; canCreate: boolean; canManage: boolean
  canReadHooks?: boolean; canEditHooks?: boolean
}) {
  const { dark, outgoing, admin, canRead, canCreate, canManage, canReadHooks = admin, canEditHooks = admin } = props
  const { text, i18n, t, action, primary, problem } = useIntegrationLabels(dark)
  const [dialog, show] = useState<Dialog>()
  const scope = outgoing ? 'webhooks' : 'integrations'
  const [term, type] = useLocalSearch(scope)
  const memory = useContext(ListQueries)?.directories
  const { select, search, offset, invalid, result } = useIntegrationDirectory(term, canRead, memory?.get(scope))
  const viewport = useRef<HTMLElement>(null)
  const ready = canRead && result.isSuccess && !invalid && term.trim() === search
  useLayoutEffect(() => {
    const element = viewport.current
    if (!ready || !memory || !element) return
    const previous = memory.get(scope)
    element.scrollTop = previous?.search === search && previous.offset === offset ? previous.top : 0
    const remember = () => memory.set(scope, { search, offset, top: element.scrollTop })
    remember()
    element.addEventListener('scroll', remember)
    return () => element.removeEventListener('scroll', remember)
  }, [ready, memory, scope, search, offset])
  const { timeZone } = useContext(PreferencesContext)
  const date = new Intl.DateTimeFormat(i18n.locale, { timeZone, dateStyle: 'medium', timeStyle: 'short' })
  const close = () => show(undefined)
  const title = text(outgoing ? 'webhooks' : 'title')
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section ref={viewport} className="min-h-0 flex-1 overflow-auto shell-inset-x py-(--shell-gutter)" aria-label={title}>
      <div className="mx-auto grid max-w-5xl min-w-0 grid-cols-1 gap-3">
        {outgoing && !canRead && canReadHooks && <KnownKeyWebhooks {...props} editable={canEditHooks} />}
        {canRead && <header className="flex flex-wrap items-center justify-end gap-2">
          <ButtonControl label={t('reload')} iconOnly appearance={action} leading={<IconRefresh />}
            onClick={() => void result.refetch()} disabled={result.isFetching || invalid} />
          {canCreate && result.isSuccess && <ButtonControl label={text('create')} leading={<IconPlus />} appearance={primary}
            onClick={() => show({ kind: 'create' })} />}
        </header>}
        {canRead && (invalid ? <Alert tone="error" dark={dark} title={text('invalidName')} /> :
          result.isError ? <Alert tone="error" dark={dark} title={problem(result.error)} /> :
          result.isPending || term.trim() !== search ? <ShellLoading>{t('loading')}</ShellLoading> : <>
            <RecordList readOnly label={title} emptyLabel={text('empty')} data={result.data.items} rowId={item => item.id}>
              {item => outgoing ? <WebhookRow dark={dark} item={item} open={() => show({ kind: 'webhooks', item })} /> :
                <article className="grid min-w-0 flex-1 grid-cols-1 gap-3 whitespace-normal">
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
                  {!item.revokedAt && (admin || canManage || canReadHooks) && <div className="flex flex-wrap items-center gap-2">
                    {admin && <ButtonControl label={text('memberships')} appearance={action}
                      onClick={() => show({ kind: 'memberships', item })} />}
                    {canReadHooks && item.scopes.includes('records:read') && <ButtonControl label={text('webhooks')} appearance={action}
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
      {dialog && canRead && (dialog.kind === 'create' ? canCreate : dialog.kind === 'memberships' ? admin : dialog.kind === 'webhooks' ? canReadHooks : canManage) &&
        (dialog.kind === 'memberships' ? <Memberships {...props} id={dialog.item.userId} close={close} /> :
        dialog.kind === 'webhooks' ? <Webhooks {...props} editable={canEditHooks} item={dialog.item} close={close} /> :
          <KeyDialog {...props} dialog={dialog} close={close} reload={() => {
            if (dialog.kind === 'create' && (term || offset)) { type(''); select({ search: '', offset: 0 }) }
            else void result.refetch()
          }} />)}
    </section>
  </FieldSet>
}

function WebhookRow({ dark, item, open }: { dark: boolean; item: Key; open: () => void }) {
  const { text, action } = useIntegrationLabels(dark)
  return <article className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 whitespace-normal">
    <div className="min-w-0 wrap-anywhere">
      <h2 className="font-semibold">{item.name}</h2>
      <p className="text-sm text-muted">{item.id}</p>
    </div>
    {item.revokedAt ? <span>{text('revoked')}</span> : !item.scopes.includes('records:read') ?
      <span>{text('noRecordAccess')}</span> :
      <ButtonControl label={text('webhooks')} appearance={action} onClick={open} />}
  </article>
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

function OneTimeValue({ dark, data }: { dark: boolean; data: Reveal }) {
  const { text } = useIntegrationLabels(dark)
  return <>
    <Alert tone="warning" dark={dark} title={text('oneTime')} />
    <CrmValue widthUnits="full" fieldType="text" label={text('keyId')} value={data.keyId} />
    {data.userId && <CrmValue widthUnits="full" fieldType="text" label={text('userId')} value={data.userId} />}
    <CrmField standalone widthUnits="full" fieldType="long_text" label={text(data.kind)} dark={dark}>
      {control => <TextareaControl {...control} readOnly value={data.value} autoRows={3} />}
    </CrmField>
  </>
}

function CopyValue({ dark, data }: { dark: boolean; data: Reveal }) {
  const { text, primary } = useIntegrationLabels(dark)
  const [copied, update] = useState<boolean>()
  return <>
    {copied !== undefined && <Alert tone={copied ? 'success' : 'error'} dark={dark} title={text(copied ? 'copied' : 'copyFailed')} />}
    <ButtonControl appearance={primary} leading={<IconCopy />} label={text('copy')} onClick={async () => {
      try { await navigator.clipboard.writeText(data.value); update(true) }
      catch { update(false) }
    }} />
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
  function submit() {
    if (valid && !reveal && !save.isPending) save.mutate()
  }
  return <SettingsDialog dark={dark} title={text(dialog.kind)} busy={save.isPending} onClose={close}
    dirty={!reveal && (!!name || !!permissions.length)} explicit={!!reveal || dialog.kind !== 'create'}
    onSubmit={dialog.kind === 'create' ? submit : undefined} footerClose={!!reveal}
    cancelLabel={reveal ? undefined : t('cancel')} actions={reveal ? <CopyValue dark={dark} data={reveal} /> :
      <ButtonControl type={dialog.kind === 'create' ? 'submit' : 'button'} onClick={dialog.kind === 'create' ? undefined : submit}
        appearance={dialog.kind === 'revoke' ? { ...primary, tone: buttonTone(dark, 'red') } : primary}
        disabled={!valid} label={text(dialog.kind === 'create' ? 'issue' : dialog.kind)} />}>
    {reveal ? <OneTimeValue dark={dark} data={reveal} /> : <>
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
    </>}
  </SettingsDialog>
}

// Subscription readers can supply a known public ID without receiving
// details of API accounts or other credentials.
function KnownKeyWebhooks(props: Props & { editable: boolean }) {
  const { dark } = props
  const { text, primary, i18n } = useIntegrationLabels(dark)
  const [value, change] = useState('')
  const [open, show] = useState(false)
  const id = z.guid().lowercase().safeParse(value.trim()).data
  return <>
    <form className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end"
      onSubmit={event => { event.preventDefault(); if (id) show(true) }}>
      <TextEntry dark={dark} label={text('keyId')} value={value} change={change}
        issue={value && !id ? i18n._('operations.invalidId') : undefined} />
      <ButtonControl label={text('webhooks')} appearance={primary} type="submit" disabled={!id} />
    </form>
    {open && id && <Webhooks {...props} item={{ id }} close={() => show(false)} />}
  </>
}

function Webhooks({ dark, csrfToken, item, close, editable }: Props & {
  editable: boolean
  item: { id: string; name?: string; userId?: string }; close: () => void
}) {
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
  const valid = choices.some(entry => entry.object === object) && events.length > 0 &&
    endpoint.trim().length <= 2048 && /^https:\/\/[a-z\d.-]+\.[a-z]+(?:\/[^\s?#]*)?$/.test(endpoint.trim())
  const actionName = (key: string) => text(key + 'Record')
  const error = result.error ?? save.error ?? catalog.error
  return <SettingsDialog dark={dark} title={text('webhooks') + ' · ' + (item.name ?? item.id)} busy={save.isPending} onClose={close}
    dirty={!reveal && (!!endpoint || !!object || !!events.length)} explicit={!!reveal || !!remove} footerClose
    actions={!editable ? undefined : reveal ? <CopyValue dark={dark} data={reveal} /> : adding || remove ? <>
      <ButtonControl appearance={dialogSecondary(dark)} label={t('cancel')}
        onClick={() => { add(false); confirm(undefined); save.reset() }} />
      <ButtonControl appearance={primary} label={text(remove ? 'unsubscribe' : 'newWebhook')}
        disabled={!remove && !valid} onClick={() => save.mutate()} />
    </> : <ButtonControl appearance={primary} label={text('newWebhook')}
      disabled={!choices.length || !result.isSuccess || result.data.items.length >= 64} onClick={() => add(true)} />}>
    {reveal ? <OneTimeValue dark={dark} data={reveal} /> : <>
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
              {editable && <ButtonControl label={text('unsubscribe')} appearance={action} onClick={() => confirm(entry)} />}
            </div>}
          </RecordList>}
        </>}
    </>}
  </SettingsDialog>
}
