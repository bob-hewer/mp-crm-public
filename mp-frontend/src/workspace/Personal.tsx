import { Tabs } from '@base-ui/react/tabs'
import { setupI18n } from '@lingui/core'
import { IconBell, IconCheck, IconRefresh, IconStar, IconStarFilled, IconX } from '@tabler/icons-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { z } from 'zod'
import en from '../../resources/i18n/en/personal.json'
import ru from '../../resources/i18n/ru/personal.json'
import { getRecord, request } from '../records'
import { ButtonControl, ToggleControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { Alert, NotificationProvider, useNotification } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { ShellAction } from '../ui/shell/ShellChrome'
import type { ShellLabels } from '../ui/shell/shell-labels'
import { Tag } from '../ui/Tag'
import { Hint } from '../ui/Hint'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { PreferencesContext } from './preferences'
import { categories, useFavorites, useInbox, useInboxHead, useStar, type Reference } from './personal-data'
import { quiet, useLabels, useSubject, type Screen } from './runtime'
import { recordSchema } from './schema'

type Props = Pick<Screen, 'dark' | 'csrfToken'>
type Panel = Props & { close: () => void }
const tabs = { favorites: IconStar, notifications: IconBell }
const entry = 'block min-w-0 flex-1 truncate rounded p-2 text-sm hover:bg-elevated hover:underline'
const path = (object: string, id: string) => '/crm/' + object + '/record/' + id

export function usePersonalLabels(dark: boolean) {
  const { i18n, action, input, problem } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useMemo(() => setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } }), [locale])
  return { t: (key: keyof typeof en) => labels._(key), action, input, locale, problem } as const
}

export function Favorite({ dark, csrfToken, schema, id }: Screen & { id: string }) {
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
  if (error) return <Hint content={problem(error)} tone="danger" trigger={
    <ButtonControl label={t('retry')} iconOnly appearance={action} leading={<IconRefresh />}
      disabled={list.isFetching} onClick={() => { write.reset(); void list.refetch() }} />
  } />
  return <Hint content={t('star')} trigger={
    <ToggleControl label={t('star')} iconOnly appearance={action} activeTone="accent" activeVariant="ghost"
      leading={found ? <IconStarFilled /> : <IconStar />} pressed={found}
      disabled={list.isPending || scan || write.isPending}
      onPressedChange={selected => write.mutate({ object, id, selected })} />
  } />
}

export function NotificationBell({ labels, ready, ...props }: Props & { labels: ShellLabels; ready: boolean }) {
  const { t, input } = usePersonalLabels(props.dark)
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
      if (notifications.categories[item.category].popup && document.visibilityState === 'visible') {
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
      <Tabs.Panel value="notifications" className="min-h-0 overflow-auto"><Inbox {...props} close={close} /></Tabs.Panel>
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
function ReferenceLink({ item, close }: { item: Reference & { commentId?: string }; close: () => void }) {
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
  return <Link ref={link} to={target} className={entry} onClick={close}>
    <span className="me-2 text-muted">{object}</span>
    {!name.isError && !schema.isError && name.data || recordId}
  </Link>
}

function Favorites({ dark, close, csrfToken }: Panel) {
  const { t, input, problem } = usePersonalLabels(dark)
  const write = useStar(csrfToken)
  const list = useFavorites()
  const items = list.data?.pages.flatMap(page => page.items) ?? []
  if (list.isError) return <Failure dark={dark} error={list.error} retry={() => void list.refetch()} />
  if (list.isPending || !items.length) return <p role="status">{t(list.isPending ? 'loading' : 'noFavorites')}</p>
  return <div className="divide-y divide-divider">
    {write.isError && <Alert dark={dark} tone="error" title={problem(write.error)} />}
    {items.map(item => <div key={item.object + '/' + item.recordId} className="flex items-center gap-1">
      <ReferenceLink item={item} close={close} />
      <Hint content={t('unstar')} trigger={
        <ButtonControl label={t('unstar')} iconOnly appearance={{ ...input, variant: 'ghost', tone: 'accent' }}
          leading={<IconStarFilled />} disabled={write.isPending}
          onClick={() => write.mutate({ object: item.object, id: item.recordId, selected: false })} />
      } />
    </div>)}
    {list.hasNextPage && <ButtonControl label={t('more')} appearance={input} disabled={list.isFetching}
      onClick={() => void list.fetchNextPage()} />}
  </div>
}

function Inbox({ dark, csrfToken, close }: Panel) {
  const { locale, t, input, problem } = usePersonalLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const [category, select] = useState('')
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
      read.isPending || !items.length ? <p role="status">{t(read.isPending ? 'loading' : 'empty')}</p> : <>
        {items.map(item => <div key={item.id} className="flex items-center gap-1 border-b border-divider py-1">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap gap-2 px-2 text-xs">
              <strong>{t(item.category)}</strong>
              <span className={item.readAt ? 'text-muted' : 'font-semibold text-content'}>{t(item.readAt ? 'readStatus' : 'newStatus')}</span>
              <time className="text-muted" dateTime={item.createdAt}>{stamp.format(new Date(item.createdAt))}</time>
            </div>
            <ReferenceLink item={item} close={close} />
          </div>
          {!item.readAt && <Hint content={t('read')} trigger={
            <ButtonControl label={t('read')} iconOnly leading={<IconCheck />} appearance={appearance} disabled={acknowledge.isPending}
              onClick={() => acknowledge.mutate({ id: item.id, operation: 'read' })} />
          } />}
          <Hint content={t('dismiss')} trigger={
            <ButtonControl label={t('dismiss')} iconOnly leading={<IconX />} appearance={appearance} disabled={acknowledge.isPending}
              onClick={() => acknowledge.mutate({ id: item.id, operation: 'dismiss' })} />
          } />
        </div>)}
        {read.hasNextPage && <ButtonControl label={t('more')} appearance={input} disabled={read.isFetching}
          onClick={() => void read.fetchNextPage()} />}
      </>}
  </div>
}
