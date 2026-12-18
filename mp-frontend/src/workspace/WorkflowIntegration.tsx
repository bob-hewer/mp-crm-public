import type { CatalogItem } from './schema'
import { createContext, useContext, useState, type ReactNode } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { TextEntry } from './BuilderFields'
import { keyPageSize, useIntegrationDirectory, useSubscriptions } from './integration-directory'
import { useIntegrationLabels } from './Memberships'

const IntegrationNames = createContext<{
  labels: Record<string, string>; items: CatalogItem[]; remember: (key: string, label: string) => void
}>({ labels: {}, items: [], remember: () => undefined })

export function WorkflowIntegrations({ items, labels, children }: {
  items: CatalogItem[]; labels?: Record<string, string>; children: ReactNode
}) {
  const [picked, set] = useState<Record<string, string>>({})
  return <IntegrationNames.Provider value={{ items, labels: { ...labels, ...picked },
    remember: (key, label) => set(old => ({ ...old, [key]: label })) }}>{children}</IntegrationNames.Provider>
}

type Props = { dark: boolean; outgoing?: boolean; value?: string; change: (id?: string) => void }

export function WorkflowIntegration({ dark, outgoing, value, change }: Props) {
  const { action, i18n } = useIntegrationLabels(dark)
  const { labels } = useContext(IntegrationNames)
  const [open, show] = useState(false)
  const title = i18n._(outgoing ? 'workflows.pickDestination' : 'workflows.pickKey')
  return <div className="grid min-w-0 gap-1">
    {outgoing && <span className="text-sm text-muted">{i18n._('workflows.httpPolicy')}</span>}
    {value && <CrmValue label={i18n._(outgoing ? 'workflows.destination' : 'workflows.webhookKey')}
      fieldType="short_text" widthUnits="full" value={labels[value] || i18n._('workflows.integrationMissing')} />}
    <div className="flex flex-wrap gap-1">
      <ButtonControl label={title} appearance={action} onClick={() => show(true)} />
      {value && <ButtonControl label={i18n._('workflows.remove')} appearance={action} onClick={() => change()} />}
    </div>
    {open && <Modal open onClose={() => show(false)} title={title}>
      <Directory dark={dark} outgoing={outgoing} title={title} close={() => show(false)}
        change={id => { change(id); show(false) }} />
    </Modal>}
  </div>
}

function Directory({ dark, outgoing, title, change, close }: Props & { title: string; close: () => void }) {
  const { action, text, t, i18n, problem } = useIntegrationLabels(dark)
  const { items, remember } = useContext(IntegrationNames)
  const [key, choose] = useState<string>()
  const { result, term, type, search, offset, select, invalid } = useIntegrationDirectory()
  const subscriptions = useSubscriptions(key)
  const current = key ? subscriptions : result
  const keys = result.data?.items.filter(item => !item.revokedAt && item.scopes.includes('records:read') &&
    (outgoing || item.scopes.includes('records:write'))) ?? []
  const options = key ? subscriptions.data?.items.filter(item => item.keyId === key)
    .map(item => ({ id: item.id, label: [item.origin, items.find(row => row.object === item.object)?.label].filter(Boolean).join(' · ') })) ?? [] :
    keys.map(item => ({ id: item.id, label: item.name }))
  const waiting = current.isPending || term.trim() !== search
  return <div className="grid w-[min(32rem,92vw)] grid-cols-1 gap-3 p-3">
    <h3 className="font-semibold">{title}</h3>
    <p className="text-sm text-muted">{i18n._(outgoing ? 'workflows.destinationHelp' : 'workflows.webhookHelp')}</p>
    {key ? <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} onClick={() => choose(undefined)} /> :
      <TextEntry dark={dark} required={false} label={text('search')} value={term} change={type}
        issue={invalid ? text('invalidName') : undefined} />}
    {current.isError ? <>
      <Alert dark={dark} tone="error" title={problem(current.error)} />
      <ButtonControl appearance={action} label={t('retry')} onClick={() => void current.refetch()} />
    </> : waiting ? !invalid && <ShellLoading>{t('loading')}</ShellLoading> : <>
      {!options.length && <p>{text(key ? 'emptyWebhooks' : 'none')}</p>}
      {options.map(item => <div key={item.id} className="grid min-w-0 gap-1">
        <ButtonControl label={item.label} className="whitespace-normal! wrap-anywhere" appearance={action}
          onClick={() => {
            if (outgoing && !key) choose(item.id)
            else { remember(item.id, item.label); change(item.id) }
          }} />
      </div>)}
      {!key && (offset > 0 || result.data?.more) && <div className="flex justify-between gap-2">
        <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} disabled={offset === 0}
          onClick={() => select({ search, offset: offset - keyPageSize })} />
        <ButtonControl label={t('forward')} appearance={dialogSecondary(dark)} disabled={!result.data?.more}
          onClick={() => select({ search, offset: offset + keyPageSize })} />
      </div>}
    </>}
    <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
  </div>
}
