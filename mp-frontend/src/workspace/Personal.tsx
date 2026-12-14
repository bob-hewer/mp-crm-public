import { Tabs } from '@base-ui/react/tabs'
import { setupI18n } from '@lingui/core'
import { IconBell, IconCheck, IconRefresh, IconSearch, IconStar, IconStarFilled, IconX } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { z } from 'zod'
import en from '../../resources/i18n/en/personal.json'
import ru from '../../resources/i18n/ru/personal.json'
import { getRecord, request, searchRecords } from '../records'
import { ButtonControl, InputControl, ToggleControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Hint } from '../ui/Hint'
import { Modal } from '../ui/Modal'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { categories, useFavorites, useInbox, useStar, type Reference } from './personal-data'
import { quiet, useLabels, useSubject, type Screen } from './runtime'
import { recordSchema } from './schema'

type Props = Pick<Screen, 'dark' | 'csrfToken'>
type Panel = Props & { close: () => void }
const tabs = { search: IconSearch, favorites: IconStar, notifications: IconBell }
const entry = 'block min-w-0 flex-1 truncate rounded p-2 text-sm hover:bg-elevated hover:underline'
const path = (object: string, id: string) => '/crm/' + object + '/record/' + id

function usePersonalLabels(dark: boolean) {
  const { i18n, action, input, problem } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useMemo(() => setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } }), [locale])
  return { t: (key: keyof typeof en) => labels._(key), action, input, locale, problem }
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

export function Personal(props: Props) {
  const { dark } = props
  const { t, action, locale } = usePersonalLabels(dark)
  const [open, show] = useState(false)
  const [tab, select] = useState('search')
  const close = () => show(false)
  return <>
    <ButtonControl label={t('title')} appearance={{ ...action, variant: 'subtle', size: 'md', fontSize: 'sm' }}
      leading={<IconSearch />} aria-haspopup="dialog" className="w-full" onClick={() => show(true)} />
    {open && <Modal open onClose={close} title={t('title')}>
      <FieldSet usage="admin" locale={locale}>
        <Tabs.Root value={tab} onValueChange={select}
          className="@container flex h-[min(34rem,90dvh)] w-[min(36rem,94vw)] flex-col gap-3 p-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-semibold">{t('title')}</h2>
            <ButtonControl iconOnly label={t('close')} appearance={{ ...action, size: 'md' }} leading={<IconX />} onClick={close} />
          </div>
          <ViewTabList label={t('title')} variant="pill" dark={dark}>
            {(['search', 'favorites', 'notifications'] as const).map(key =>
              <ViewTab key={key} value={key} icon={tabs[key]} active={tab === key} name={t(key)} />)}
          </ViewTabList>
          <Tabs.Panel value="search" className="min-h-0 overflow-auto"><Search {...props} close={close} /></Tabs.Panel>
          <Tabs.Panel value="favorites" className="min-h-0 overflow-auto"><Favorites {...props} close={close} /></Tabs.Panel>
          <Tabs.Panel value="notifications" className="min-h-0 overflow-auto"><Inbox {...props} close={close} /></Tabs.Panel>
        </Tabs.Root>
      </FieldSet>
    </Modal>}
  </>
}

function Failure({ dark, error, retry }: { dark: boolean; error: unknown; retry: () => void }) {
  const { t, problem, input } = usePersonalLabels(dark)
  return <div className="flex items-center gap-2">
    <Alert dark={dark} tone="error" title={problem(error)} />
    <ButtonControl label={t('retry')} appearance={input} onClick={retry} />
  </div>
}

function Search({ dark, csrfToken, close }: Panel) {
  const { t } = usePersonalLabels(dark)
  const subject = useSubject()
  const [typed, type] = useState('')
  const [query, search] = useState('')
  const text = typed.trim()
  const invalid = Array.from(text).length > 256 || text.includes('\0')
  useEffect(() => {
    const timer = setTimeout(() => search(text), 220)
    return () => clearTimeout(timer)
  }, [text])
  const ready = !!text && !invalid && text === query
  const results = useQuery({
    ...quiet, queryKey: ['crm', 'search', subject, query], enabled: ready,
    queryFn: ({ signal }) => searchRecords({ search: query, limit: 200, includeAvatar: false, includeCover: false }, csrfToken, signal),
  })
  const items = results.data ?? []
  return <div className="grid gap-2">
    <CrmField standalone dark={dark} fieldType="short_text" widthUnits="full" label={t('query')} issue={invalid ? t('limit') : undefined}>
      {control => <InputControl {...control} autoFocus value={typed} onValueChange={type} leading={<IconSearch />}
        clear={{ label: t('clear'), onClear: () => type('') }} />}
    </CrmField>
    {!text ? <p className="text-sm text-muted">{t('start')}</p> : invalid ? null :
      !ready || results.isPending ? <p role="status">{t('loading')}</p> :
      results.isError ? <Failure error={results.error} dark={dark} retry={() => void results.refetch()} /> :
      !items.length ? <p role="status">{t('noResults')}</p> : <>
        {items.map(({ object, id, values }, index) => {
          const title = Object.values(values)[0]
          return <div key={object + id} className="min-w-0">
            {items[index - 1]?.object !== object && <h3 className="px-2 pt-2 text-sm font-semibold text-muted">{object}</h3>}
            <Link to={path(object, id)} className={entry} onClick={close}>{typeof title === 'string' && title || id}</Link>
          </div>
        })}
        {items.length === 200 && <p role="status">{t('narrow')}</p>}
      </>}
  </div>
}

// Personal lists contain references only. Resolve titles for visible rows,
// sharing one schema per object and one authorized read per referenced card.
function ReferenceLink({ item, close }: { item: Reference; close: () => void }) {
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
  return <Link ref={link} to={path(object, recordId)} className={entry} onClick={close}>
    <span className="me-2 text-muted">{object}</span>
    {!name.isError && !schema.isError && name.data || recordId}
  </Link>
}

function Favorites({ dark, close }: Panel) {
  const { t, input } = usePersonalLabels(dark)
  const list = useFavorites()
  const items = list.data?.pages.flatMap(page => page.items) ?? []
  if (list.isError) return <Failure dark={dark} error={list.error} retry={() => void list.refetch()} />
  if (list.isPending || !items.length) return <p role="status">{t(list.isPending ? 'loading' : 'noFavorites')}</p>
  return <div className="divide-y divide-divider">
    {items.map(item => <ReferenceLink key={item.recordId} item={item} close={close} />)}
    {list.hasNextPage && <ButtonControl label={t('more')} appearance={input} disabled={list.isFetching}
      onClick={() => void list.fetchNextPage()} />}
  </div>
}

function Inbox({ dark, csrfToken, close }: Panel) {
  const { locale, t, input, problem } = usePersonalLabels(dark)
  const [category, select] = useState('')
  const { read, acknowledge } = useInbox(csrfToken, category)
  const unread = read.data?.pages[0]?.unread ?? 0
  const items = read.data?.pages.flatMap(page => page.items) ?? []
  const appearance = { ...input, variant: 'ghost', tone: 'content' } as const
  const stamp = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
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
              <strong>{t(item.category)}</strong><time className="text-muted" dateTime={item.createdAt}>{stamp.format(new Date(item.createdAt))}</time>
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
