import { DiagnosticHistory, useDiagnosticHistory } from './DiagnosticReport'
import { Tabs } from '@base-ui/react/tabs'
import { componentI18n } from '../i18n'
import { IconBell, IconCheck, IconRefresh, IconStar, IconStarFilled, IconX } from '@tabler/icons-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { z } from 'zod'
import type en from '../../resources/i18n/en/personal.json'
import { getRecord, request } from '../records'
import { ButtonControl, ToggleControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { Alert, NotificationProvider, useNotification } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { RecordList } from '../ui/records/RecordList'
import { RecordLabel } from '../ui/RelationPicker'
import { ShellAction } from '../ui/shell/ShellChrome'
import type { ShellLabels } from '../ui/shell/shell-labels'
import { Tag } from '../ui/Tag'
import { Hint } from '../ui/Hint'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { PreferencesContext } from './preferences'
import { useLocalSearch } from './local-search'
import { useWorkspaceCard } from './card-navigation'
import { categories, useFavorites, useInbox, useInboxHead, useStar, type Reference } from './personal-data'
import { quiet, useLabels, useSubject, type Screen } from './runtime'
import { recordSchema } from './schema'

type Props = Pick<Screen, 'dark' | 'csrfToken'>
type Panel = Props & { close: () => void }
const tabs = { favorites: IconStar, notifications: IconBell }
const entry = 'flex min-w-0 flex-1 items-center gap-2 py-1 crm-link'
const path = (object: string, id: string) => '/crm/' + object + '/record/' + id

export function usePersonalLabels(dark: boolean) {
  const { i18n, action, input, problem } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = componentI18n(locale, 'personal')
  return { t: (key: keyof typeof en) => labels._(key), action, input, locale, problem } as const
}

export function useFavoriteCommand({ dark, csrfToken, schema, id }: Screen & { id: string }) {
  const { t, action, problem } = usePersonalLabels(dark)
  const { object } = schema
  const list = useFavorites()
  const write = useStar(csrfToken)
  const found = !!list.data?.pages.some(page => page.items.some(item => item.recordId === id && item.object === object))
  // No per-record status endpoint exists. A miss is definitive only at the end.
  const scan = !found && list.hasNextPage
  useEffect(() => {
    if (scan && !list.isFetching && !list.isError) void list.fetchNextPage()
  }, [scan, list.isFetching, list.isError, list.fetchNextPage])
  const error = list.error ?? write.error
  const label = error ? t('retry') : t('star')
  const icon = error ? <IconRefresh /> : found ? <IconStarFilled /> : <IconStar />
  const disabled = error ? list.isFetching : list.isPending || scan || write.isPending
  const onClick = () => {
    if (error) { write.reset(); void list.refetch() }
    else write.mutate({ object, id, selected: !found })
  }
  const control = error
    ? <ButtonControl label={label} iconOnly appearance={action} leading={icon} disabled={disabled} onClick={onClick} />
    : <ToggleControl label={label} iconOnly appearance={action} activeTone="accent" activeVariant="ghost"
      leading={icon} pressed={found} disabled={disabled} onPressedChange={onClick} />
  return {
    commands: [{ id: 'favorite', label: found && !error ? t('unstar') : label, icon, disabled, onClick }],
    control: <Hint content={error ? problem(error) : label} tone={error ? 'danger' : undefined} trigger={control} />,
  }
}

export function NotificationBell({ labels, ready, ...props }: Props & { labels: ShellLabels; ready: boolean }) {
  const { t, input } = usePersonalLabels(props.dark)
  useDiagnosticHistory(props.csrfToken)
  const unread = useNotificationCount(props.csrfToken)
  const [mounted, setMounted] = useState(false)
  // The shell's portal target is attached on its first commit. A later mount
  // lets the toast stack inherit the live theme without remounting the trigger.
  useEffect(() => setMounted(true), [])
  const badge = unread > 0 ? {
    label: t('unread') + ' ' + unread,
    content: <Tag label={unread > 99 ? '99+' : String(unread)} shape="pill"
      appearance={{ ...input, size: '2xs', fontSize: '2xs', tone: 'accent', variant: 'solid' }} />,
  } : undefined
  return <>
    <ShellAction action="notifications" t={labels} badge={badge}>
      {close => <Personal {...props} close={close} />}
    </ShellAction>
    {ready && mounted && <NotificationProvider label={t('notifications')} closeLabel={t('close')} dark={props.dark}>
      <NotificationListener {...props} />
    </NotificationProvider>}
  </>
}

export function useNotificationCount(csrfToken: string) {
  const head = useInboxHead(Boolean(csrfToken))
  return head.isError ? 0 : head.data?.unread ?? 0
}

export function NotificationListener({ dark, csrfToken }: Props) {
  const { t } = usePersonalLabels(dark)
  const { notifications } = useContext(PreferencesContext)
  const subject = useSubject()
  const client = useQueryClient()
  const notify = useNotification()
  // The rail counter already polls this query. Subscribe to its cache
  // updates without starting another timer for the same mailbox.
  const head = useInboxHead(false)
  const first = csrfToken && !head.isError ? head.data : undefined
  const seen = useRef<{ time: number; ids: Set<string> } | undefined>(undefined)
  useEffect(() => {
    if (!first) return
    const previous = seen.current
    const time = Math.max(previous?.time ?? 0, ...first.items.map(row => Date.parse(row.createdAt)))
    const ids = previous?.time === time ? new Set(previous.ids) : new Set<string>()
    // Loading an existing mailbox is silent. Newer items alone can produce
    // popups, even if an old page reappears after a dismissal or refresh.
    for (const item of first.items) {
      const current = Date.parse(item.createdAt)
      if (current === time) ids.add(item.id)
      if (!previous || item.readAt || current < previous.time || previous.ids.has(item.id)) continue
      if (item.category !== 'webhook_disabled' && notifications.categories[item.category].popup && document.visibilityState === 'visible') {
        notify({ tone: 'info', title: t(item.category), description: t('newNotice') })
      }
    }
    seen.current = { time, ids }
  }, [first, notifications, notify, t])

  useEffect(() => {
    if (typeof navigator.clearAppBadge !== 'function' || typeof navigator.setAppBadge !== 'function') return
    if (first?.unread && notifications.badge) void navigator.setAppBadge(first.unread).catch(() => {})
    else void navigator.clearAppBadge().catch(() => {})
  }, [first?.unread, notifications.badge])
  useEffect(() => {
    const refresh = (event: MessageEvent) => {
      if (event.data?.type === 'mpcrm:inbox') void client.invalidateQueries({ queryKey: ['crm', 'notifications', subject] })
    }
    navigator.serviceWorker?.addEventListener('message', refresh)
    return () => {
      navigator.serviceWorker?.removeEventListener('message', refresh)
      if (typeof navigator.clearAppBadge === 'function') void navigator.clearAppBadge().catch(() => {})
    }
  }, [client, subject])
  return null
}

export function Personal({ close, ...props }: Panel) {
  const { dark } = props
  const { t, action, locale } = usePersonalLabels(dark)
  const [tab, select] = useState('notifications')
  return <FieldSet usage="admin" locale={locale}>
    <Tabs.Root value={tab} onValueChange={select}
      className="@container flex h-[min(30rem,calc(var(--available-height)-2rem))] min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">{t('title')}</h2>
        <ButtonControl iconOnly label={t('close')} appearance={{ ...action, size: 'md' }} leading={<IconX />} onClick={close} />
      </div>
      <ViewTabList label={t('title')} variant="pill" dark={dark}>
        {(['notifications', 'favorites'] as const).map(key =>
          <ViewTab key={key} value={key} icon={tabs[key]} active={tab === key} name={t(key)} />)}
      </ViewTabList>
      <Tabs.Panel value="notifications" className="min-h-0 overflow-auto"><DiagnosticHistory dark={dark} /><Inbox {...props} close={close} /></Tabs.Panel>
      <Tabs.Panel value="favorites" className="min-h-0 overflow-auto"><Favorites {...props} close={close} /></Tabs.Panel>
    </Tabs.Root>
  </FieldSet>
}

function Failure({ dark, error, retry }: { dark: boolean; error: unknown; retry: () => void }) {
  const { t, problem, input } = usePersonalLabels(dark)
  return <div className="flex items-center gap-2">
    <Alert dark={dark} tone="error" title={problem(error)} />
    <ButtonControl label={t('retry')} appearance={input} onClick={retry} />
  </div>
}

// Personal lists contain references only. Resolve titles for visible rows,
// sharing one schema per object and one authorized read per referenced card.
function ReferenceLink({ item, close, dark, notification }: Pick<Panel, 'close' | 'dark'> & {
  item: Reference & { commentId?: string }; notification?: boolean
}) {
  const { object, recordId } = item
  const subject = useSubject()
  const link = useRef<HTMLAnchorElement>(null)
  const [visible, show] = useState(false)
  useEffect(() => {
    if (!link.current) return
    const observer = new IntersectionObserver(([entry]) => show(entry.isIntersecting))
    observer.observe(link.current)
    return () => observer.disconnect()
  }, [])
  const schema = useQuery({
    ...quiet, enabled: visible, queryKey: ['crm', 'schema', subject, object],
    queryFn: async ({ signal }) => recordSchema.extend({ object: z.literal(object) }).parse(
      await request('records/' + object + '/schema', { method: 'GET' }, signal)),
  })
  const titleField = schema.data?.titleField
  const name = useQuery({
    ...quiet, enabled: visible && !!titleField && !schema.isError, staleTime: 15000,
    queryKey: ['crm', 'reference', subject, object, recordId, titleField],
    queryFn: async ({ signal }) => {
      const row = await getRecord(object, recordId, { includeAvatar: false, includeCover: false }, signal)
      const value = row.values[titleField!]
      return typeof value === 'string' ? value : null
    },
  })
  const target = path(object, recordId) + (item.commentId ? '?comment=' + item.commentId : '')
  return <Link ref={link} to={target} {...useWorkspaceCard(notification ? 'notification' : 'other')} className={entry} onClick={close}>
    <RecordLabel dark={dark} size="xs" object={{ key: object, label: object, palette: 'slate' }}
      record={{ id: recordId, object, label: !name.isError && !schema.isError && name.data || recordId, canOpen: true }} />
  </Link>
}

function Favorites({ dark, close, csrfToken }: Panel) {
  const { t, input, problem } = usePersonalLabels(dark)
  const write = useStar(csrfToken)
  const list = useFavorites()
  const items = list.data?.pages.flatMap(page => page.items) ?? []
  if (list.isError) return <Failure dark={dark} error={list.error} retry={() => void list.refetch()} />
  if (list.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
  return <div className="grid min-w-0 gap-2">
    {write.isError && <Alert dark={dark} tone="error" title={problem(write.error)} />}
    <RecordList readOnly label={t('favorites')} emptyLabel={t('noFavorites')} data={items} rowId={item => item.object + '/' + item.recordId}>
      {item => <>
        <ReferenceLink dark={dark} item={item} close={close} />
        <Hint content={t('unstar')} trigger={
          <ButtonControl label={t('unstar')} iconOnly appearance={{ ...input, variant: 'ghost', tone: 'accent' }}
            leading={<IconStarFilled />} disabled={write.isPending}
            onClick={() => write.mutate({ object: item.object, id: item.recordId, selected: false })} />
        } />
      </>}
    </RecordList>
    {list.hasNextPage && <ButtonControl label={t('more')} appearance={input} disabled={list.isFetching}
      onClick={() => void list.fetchNextPage()} />}
  </div>
}

function Inbox({ dark, csrfToken, close }: Panel) {
  const { locale, t, input, problem } = usePersonalLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const [category, select] = useState('')
  const [, searchWebhooks] = useLocalSearch('webhooks')
  const { read, acknowledge } = useInbox(csrfToken, category)
  const unread = read.data?.pages[0]?.unread ?? 0
  const items = read.data?.pages.flatMap(page => page.items) ?? []
  const appearance = { ...input, variant: 'ghost', tone: 'content' } as const
  const stamp = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium', timeStyle: 'short' })
  return <div className="grid gap-2">
    <div className="flex flex-wrap items-end gap-2">
      <CrmField standalone dark={dark} fieldType="enum" label={t('category')}>
        {control => <SelectControl {...control} items={['', ...categories]} emptyLabel={t('all')} value={category}
          itemLabels={Object.fromEntries([['', t('all')], ...categories.map(key => [key, t(key)])])}
          onValueChange={key => { acknowledge.reset(); select(key ?? '') }} />}
      </CrmField>
      {!read.isError && <p className="text-sm" role="status">{t('unread')} {unread}</p>}
      {!!unread && !read.isError && <ButtonControl appearance={input} label={t('readAll')} disabled={acknowledge.isPending}
        onClick={() => acknowledge.mutate({ operation: 'read-all' })} />}
    </div>
    {acknowledge.isError && <Alert dark={dark} tone="error" title={problem(acknowledge.error)} />}
    {read.isError ? <Failure dark={dark} error={read.error} retry={() => void read.refetch()} /> :
      read.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : <>
        <RecordList readOnly label={t('notifications')} emptyLabel={t('empty')} data={items} rowId={item => item.id}>
          {item => <>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap gap-2 text-xs">
                <strong>{item.category === 'task_digest'
                  ? <Link to="/crm/tasks/digest" className="underline" onClick={close}>{t(item.category)}</Link>
                  : t(item.category)}</strong>
                <span className={item.readAt ? 'text-muted' : 'font-semibold text-content'}>{t(item.readAt ? 'readStatus' : 'newStatus')}</span>
                <time className="text-muted" dateTime={item.createdAt}>{stamp.format(new Date(item.createdAt))}</time>
              </div>
              {item.category === 'webhook_disabled'
                ? <Link to="/crm/webhooks" className={entry} onClick={() => {
                  searchWebhooks(Array.from(item.webhookLabel).slice(0, 160).join(''))
                  close()
                }}>{item.webhookLabel}</Link>
                : <ReferenceLink dark={dark} item={item} close={close} notification />}
            </div>
            {!item.readAt && <Hint content={t('read')} trigger={
              <ButtonControl label={t('read')} iconOnly leading={<IconCheck />} appearance={appearance} disabled={acknowledge.isPending}
                onClick={() => acknowledge.mutate({ id: item.id, operation: 'read' })} />
            } />}
            <Hint content={t('dismiss')} trigger={
              <ButtonControl label={t('dismiss')} iconOnly leading={<IconX />} appearance={appearance} disabled={acknowledge.isPending}
                onClick={() => acknowledge.mutate({ id: item.id, operation: 'dismiss' })} />
            } />
          </>}
        </RecordList>
        {read.hasNextPage && <ButtonControl label={t('more')} appearance={input} disabled={read.isFetching}
          onClick={() => void read.fetchNextPage()} />}
      </>}
  </div>
}
