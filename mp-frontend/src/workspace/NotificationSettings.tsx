import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { SwitchControl } from '../ui/ValueControls'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { usePersonalLabels } from './Personal'
import { useSettingTarget } from './setting-target'
import { categories } from './personal-data'
import { PreferencesContext, type NotificationPreferences } from './preferences'
import { quiet, useSubject } from './runtime'

type Props = { dark: boolean; csrfToken: string; change: (next: NotificationPreferences) => void; value?: NotificationPreferences }
const path = 'notifications/push/subscription'
const config = z.object({ publicKey: z.string().regex(/^[A-Za-z0-9_-]+$/) })
const status = z.object({ enabled: z.boolean() })
class PermissionDenied extends Error {}

function supported() {
  return window.isSecureContext && !!navigator.serviceWorker && typeof PushManager !== 'undefined' && typeof Notification !== 'undefined'
}

async function current() {
  const registration = await navigator.serviceWorker.getRegistration('/')
  return registration?.pushManager.getSubscription()
}

async function connected(csrfToken: string, signal?: AbortSignal) {
  const subscription = await current()
  if (!subscription) return false
  const body = { endpoint: subscription.endpoint }
  return status.parse(await request(path + '/status', { method: 'POST', csrfToken, body }, signal)).enabled
}

async function connect(csrfToken: string) {
  if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') throw new PermissionDenied()
  const data = config.parse(await request('notifications/push/config', { method: 'GET' }))
  const raw = atob(data.publicKey.replaceAll('-', '+').replaceAll('_', '/'))
  const applicationServerKey = Uint8Array.from(raw, char => char.charCodeAt(0))
  await navigator.serviceWorker.register('/notification-sw.js', { scope: '/', updateViaCache: 'none' })
  const registration = await navigator.serviceWorker.ready
  const existing = await registration.pushManager.getSubscription()
  const subscription = existing ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })
  await request(path, { method: 'PUT', csrfToken, body: subscription.toJSON() })
}

async function disconnect(csrfToken: string) {
  const subscription = await current()
  if (!subscription) return
  const body = { endpoint: subscription.endpoint }
  // Another tab may already have associated this browser with a new account.
  const owner = status.parse(await request(path + '/status', { method: 'POST', csrfToken, body }))
  if (!owner.enabled) return
  await request(path, { method: 'DELETE', csrfToken, body })
  await subscription.unsubscribe()
}

function Device({ dark, csrfToken }: Pick<Props, 'dark' | 'csrfToken'>) {
  const { t, problem, input } = usePersonalLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const queryKey = ['crm', 'push-device', subject]
  const result = useQuery({
    ...quiet, queryKey, enabled: supported(),
    queryFn: ({ signal }) => connected(csrfToken, signal),
  })
  const action = useMutation({
    ...quiet, mutationFn: (enable: boolean) => enable ? connect(csrfToken) : disconnect(csrfToken),
    onSettled: async () => { await client.invalidateQueries({ queryKey }) },
  })
  if (!supported()) return <Alert dark={dark} tone="info" title={t('unsupported')} />
  if (result.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
  const error = result.error ?? action.error
  const denied = Notification.permission === 'denied' || error instanceof PermissionDenied
  const issue = error instanceof RecordRequestError && error.code === 'push_conflict' ? t('conflict') :
    error instanceof RecordRequestError && error.code === 'push_unavailable' ? t('unavailable') : problem(error)
  const appearance = { ...input, size: 'md' } as const
  return <>
    {denied && <Alert dark={dark} tone="warning" title={t('allowPush')} />}
    {error && !(error instanceof PermissionDenied) && <Alert dark={dark} tone="error" title={issue} />}
    {result.isError ?
      <ButtonControl label={t('retry')} appearance={appearance} onClick={() => void result.refetch()} disabled={result.isFetching} /> :
      <ButtonControl appearance={appearance} label={t(result.data ? 'disconnect' : 'connect')}
        disabled={action.isPending || result.isFetching || !result.data && Notification.permission === 'denied'}
        onClick={() => action.mutate(!result.data)} />}
  </>
}

function Switch({ dark, label, checked, change }: {
  dark: boolean; label: string; checked: boolean; change: (next: boolean) => void
}) {
  return <CrmField dark={dark} standalone hideLabel widthUnits="full" fieldType="boolean" label={label}>
    {control => <SwitchControl {...control} checked={checked} onCheckedChange={change}
      appearance={{ ...control.appearance, variant: 'none' }} />}
  </CrmField>
}

export function NotificationSettings({ dark, csrfToken, change, value }: Props) {
  const { t } = usePersonalLabels(dark)
  const target = useSettingTarget()
  const preferences = useContext(PreferencesContext)
  const settings = value ?? preferences.notifications
  return <section className="grid gap-3">
    <h2 className="font-semibold">{t('notifications')}</h2>
    <div ref={target('badge')}><Switch dark={dark} label={t('badge')} checked={settings.badge} change={badge => change({ ...settings, badge })} /></div>
    <p className="text-sm text-muted">{t('deviceHint')}</p>
    <div className="grid justify-items-start gap-2"><Device dark={dark} csrfToken={csrfToken} /></div>
    <div className="grid gap-2 sm:grid-cols-2">
      {categories.map(category => (['popup', 'push'] as const).map(channel =>
        <div key={category + channel} ref={target(category + '.' + channel)}>
          <Switch dark={dark} label={t(channel) + ' · ' + t(category)}
            checked={settings.categories[category][channel]} change={enabled => change({
              ...settings, categories: { ...settings.categories, [category]: { ...settings.categories[category], [channel]: enabled } },
            })} />
        </div>))}
    </div>
  </section>
}
