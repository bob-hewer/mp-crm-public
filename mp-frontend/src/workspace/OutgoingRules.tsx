import { IconHistory, IconPencil, IconPlus, IconRefresh, IconTrash } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useState, type ReactNode } from 'react'
import { diagnosticEvent, reportDiagnostic } from '../diagnostics'
import { DiagnosticReport } from './DiagnosticReport'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { SwitchControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { RecordList } from '../ui/records/RecordList'
import { SettingsDialog } from '../ui/SettingsDialog'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { keyPageSize, outgoingPath as path, outgoingSummary as summary, useDirectoryPage } from './integration-directory'
import { useIntegrationLabels } from './Memberships'
import { OutgoingEditor } from './OutgoingEditor'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useSubject } from './runtime'

const directory = z.object({ items: summary.array(), more: z.boolean(), origins: z.string().array().optional() })
const timestamp = z.iso.datetime({ offset: true })
const history = z.object({ items: z.object({
  diagnostic: diagnosticEvent.optional().catch(undefined), id: z.guid(), at: timestamp, status: z.int().optional(), nextAt: timestamp.optional(),
  attempts: z.object({ diagnostic: diagnosticEvent.optional().catch(undefined), at: timestamp, retryCount: z.int().nonnegative(), status: z.int().optional() }).array().optional(),
  destination: z.enum(['primary', 'additional']),
  state: z.enum(['queued', 'running', 'skipped', 'failed', 'delivered', 'canceled', 'retrying', 'waiting', 'httpRecordTooLarge', 'httpBatchChanged']),
}).array() })
type Rule = z.infer<typeof summary>
type Recipient = 'primary' | 'additional'

function noRecipients(row: Rule) {
  return row.primaryDisabled && !row.additionalActive
}

type Props = Pick<Screen, 'dark' | 'csrfToken'>

export function OutgoingRules({ dark, csrfToken, editable, canAddAction, canEditAction, children }: Props & { editable: boolean; canAddAction?: boolean; canEditAction?: boolean; children?: ReactNode }) {
  const { text, i18n, t, action, primary, problem } = useIntegrationLabels(dark)
  const [selected, show] = useState<Rule>()
  const [edit, open] = useState<Rule | 'new'>()
  const [remove, confirm] = useState<Rule>()
  const { term, type, select, search, offset, invalid, result, viewport } = useDirectoryPage('webhooks', path, directory)
  const title = text('webhooks')
  const client = useQueryClient()
  function refreshCommands() {
    void client.invalidateQueries({ queryKey: ['crm', 'actions'] })
    void client.invalidateQueries({ queryKey: ['crm', 'workflows'] })
    void client.invalidateQueries({ queryKey: ['crm', 'managedAction'] })
  }
  const update = useMutation({
    ...quiet,
    mutationFn: async ({ row, active, recover }: { row: Rule; active?: boolean; recover?: Recipient }) => {
      await request(path + '/' + row.id, { method: active === undefined ? 'DELETE' : 'PATCH', csrfToken,
        body: { revision: row.revision, active, recover } })
    },
    onSuccess: (_, { active }) => {
      refreshCommands()
      confirm(undefined)
      if (active === undefined && offset && result.data?.items.length === 1) select({ search, offset: offset - keyPageSize })
      else void result.refetch()
    },
  })
  function restore(row: Rule, recover: Recipient) {
    const enable = !row.active && noRecipients(row)
    return <ButtonControl label={text(enable ? 'restoreAndEnable' : 'restoreAddress') + ' · ' + text(recover)}
      appearance={{ ...action, size: 'sm' }} disabled={update.isPending || result.isFetching}
      onClick={() => update.mutate({ row, recover, active: row.active || !!enable })} />
  }
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section ref={viewport} className="shell-page" aria-label={title}>
      <div className="grid max-w-5xl min-w-0 grid-cols-1 gap-3">
        <header className="flex flex-wrap items-center justify-end gap-2">
          <ButtonControl label={t('reload')} iconOnly appearance={action} leading={<IconRefresh />}
            onClick={() => void result.refetch()} disabled={result.isFetching || invalid} />
          {editable && result.isSuccess && <ButtonControl label={text('newRule')} appearance={primary} leading={<IconPlus />}
            onClick={() => open('new')} />}
        </header>
        {!remove && update.isError && <Alert tone="error" dark={dark} title={problem(update.error)} />}
        {invalid ? <Alert tone="error" dark={dark} title={text('invalidName')} /> :
          result.isError ? <Alert tone="error" dark={dark} title={problem(result.error)} /> :
          result.isPending || term.trim() !== search ? <ShellLoading>{t('loading')}</ShellLoading> : <>
            <RecordList readOnly label={title} emptyLabel={text('emptyRules')} data={result.data.items} rowId={item => item.id}>
              {item => <article className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 whitespace-normal">
                <div className="min-w-0 wrap-anywhere">
                  <h2 className="font-semibold">{item.label}</h2>
                  <p className="text-sm text-muted">{item.object || i18n._('workflows.global')} · {text(item.active ? 'active' : 'inactive')}{item.active && item.activeVersion ? ' · ' + item.activeVersion : ''}</p>
                  {(item.primaryDisabled || item.additionalActive !== undefined) &&
                    <div className="flex flex-wrap gap-x-3 text-sm text-muted">
                      <span>{text('primary')} · {text(item.primaryDisabled ? 'inactive' : 'active')}</span>
                      {item.additionalActive !== undefined && <span>{text('additional')} · {text(item.additionalActive ? 'active' : 'inactive')}</span>}
                    </div>}
                  {editable && (item.primaryDisabled || item.additionalActive === false) &&
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      {item.primaryDisabled && restore(item, 'primary')}
                      {item.additionalActive === false && restore(item, 'additional')}
                      <span className="text-sm text-muted">{text('newEventsOnly')}</span>
                    </div>}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {editable && <>
                    <SwitchControl hideLabel label={text('active') + ' · ' + item.label} appearance={{ ...action, variant: 'none' }}
                      checked={item.active} disabled={update.isPending || result.isFetching || (!item.active && noRecipients(item))}
                      onCheckedChange={active => update.mutate({ row: item, active })} />
                    <ButtonControl label={text('editRule')} appearance={action} leading={<IconPencil />} onClick={() => open(item)} />
                  </>}
                  <ButtonControl label={text('deliveryHistory')} appearance={action} leading={<IconHistory />} onClick={() => show(item)} />
                  {editable && <ButtonControl label={text('unsubscribe') + ' · ' + item.label} iconOnly appearance={{ ...action, tone: 'danger' }}
                    leading={<IconTrash />} onClick={() => { update.reset(); confirm(item) }} />}
                </div>
              </article>}
            </RecordList>
            {(offset > 0 || result.data.more) && <footer className="flex justify-between gap-2">
              <ButtonControl label={t('back')} appearance={action} disabled={offset === 0}
                onClick={() => select({ search, offset: offset - keyPageSize })} />
              <ButtonControl label={t('forward')} appearance={action} disabled={!result.data.more}
                onClick={() => select({ search, offset: offset + keyPageSize })} />
            </footer>}
          </>}
        {children && <details><summary className="cursor-pointer text-sm text-muted">{text('signedSubscriptions')}</summary>{children}</details>}
      </div>
      {editable && edit && <OutgoingEditor dark={dark} csrfToken={csrfToken} canEditAction={canEditAction} canAddAction={canAddAction} id={edit === 'new' ? undefined : edit.id}
        withdrawn={() => { refreshCommands(); void result.refetch() }}
        close={() => open(undefined)} origins={result.data?.origins ?? []} saved={() => {
          refreshCommands()
          open(undefined)
          if (edit === 'new' && (term || offset)) { type(''); select({ search: '', offset: 0 }) }
          else void result.refetch()
        }} />}
      {editable && remove && <SettingsDialog dark={dark} title={text('unsubscribe')} cancelLabel={t('cancel')}
        busy={update.isPending} onClose={() => { update.reset(); confirm(undefined) }}
        actions={<ButtonControl label={text('unsubscribe')} appearance={{ ...primary, tone: 'danger' }} onClick={() => update.mutate({ row: remove })} />}>
        <Alert tone="warning" dark={dark} title={remove.label} description={text('removeRuleHint')} />
        {update.isError && <Alert tone="error" dark={dark} title={problem(update.error)} />}
      </SettingsDialog>}
      {selected && <DeliveryHistory dark={dark} csrfToken={csrfToken} rule={selected} close={() => show(undefined)} />}
    </section>
  </FieldSet>
}

function DeliveryHistory({ dark, csrfToken, rule, close }: Props & { rule: Rule; close: () => void }) {
  const { text, i18n, t, action, problem } = useIntegrationLabels(dark)
  const subject = useSubject()
  const { timeZone } = useContext(PreferencesContext)
  const stateLabel = (state: string) => state === 'httpRecordTooLarge' || state === 'httpBatchChanged'
    ? i18n._('workflows.' + state) : text('delivery.' + state)
  const date = new Intl.DateTimeFormat(i18n.locale, { timeZone, dateStyle: 'medium', timeStyle: 'medium' })
  const result = useQuery({
    ...quiet, queryKey: ['crm', path, subject, 'history', rule.id],
    queryFn: async ({ signal }) => {
      const result = history.parse(await request(path + '/' + rule.id + '/history', { method: 'GET' }, signal))
      reportDiagnostic(csrfToken, result.items.map(row => row.diagnostic))
      return result
    },
  })
  return <SettingsDialog dark={dark} title={text('deliveryHistory') + ' · ' + rule.label} onClose={close} footerClose
    actions={<ButtonControl label={t('reload')} appearance={action} leading={<IconRefresh />} disabled={result.isFetching}
      onClick={() => void result.refetch()} />}>
    {result.isError ? <Alert dark={dark} tone="error" title={problem(result.error)} /> :
      result.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
        (['primary', 'additional'] as const).map(destination => {
          const rows = result.data.items.filter(row => row.destination === destination)
          if (destination === 'additional' && rule.additionalActive === undefined && !rows.length) return null
          return <div key={destination} className="grid min-w-0 gap-2">
            <h3 className="font-semibold">{text(destination)}</h3>
            <RecordList readOnly label={text(destination)} emptyLabel={text('noDeliveries')} data={rows} rowId={row => row.id}>
              {row => <div className="grid min-w-0 flex-1 gap-1 whitespace-normal">
                <div className="flex flex-wrap justify-between gap-x-2">
                  <time dateTime={row.at}>{date.format(new Date(row.at))}</time>
                  <span>{stateLabel(row.state)}{row.status && ' · HTTP ' + row.status}</span>
                </div>
                <DiagnosticReport dark={dark} event={row.diagnostic} />
                {row.nextAt && <span className="text-sm text-muted">{text('nextAttempt')} ·{' '}
                  <time dateTime={row.nextAt}>{date.format(new Date(row.nextAt))}</time>
                </span>}
                {!!row.attempts?.length && <details className="text-sm" onToggle={event => {
                  if (event.currentTarget.open) reportDiagnostic(csrfToken, row.attempts!.map(attempt => attempt.diagnostic).reverse())
                }}>
                  <summary className="cursor-pointer">{text('attempts')} · {row.attempts.length}</summary>
                  {row.attempts.map(attempt => <div key={attempt.retryCount} className="flex flex-wrap justify-between gap-x-2">
                    <time dateTime={attempt.at}>{date.format(new Date(attempt.at))}</time>
                    <span>{text('retryCount')} {attempt.retryCount} · {attempt.status ? 'HTTP ' + attempt.status : text('noResponse')}</span>
                    <DiagnosticReport dark={dark} event={attempt.diagnostic} />
                  </div>)}
                </details>}
              </div>}
            </RecordList>
          </div>
        })}
  </SettingsDialog>
}
