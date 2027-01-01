import { Button } from '../../components/ui/button'
import { useCallback, useState } from 'react'
import { setPreviewColors, usePreviewColors } from '../preview-theme'
import {
  IconBriefcase2, IconBuilding, IconCalendarEvent, IconFolderOpen, IconHeadphones, IconUser, IconUsers, IconUsersGroup,
} from '@tabler/icons-react'
import { LocalSearch, ShellSearch } from './ShellSearch'
import { InterfaceSettings, type InterfaceLocale } from '../InterfaceSettings'
import { ShellActions, ExchangeActions } from './ShellActions'
import { avatarInitials } from '../../record-images'
import { AccountActions, SectionRail, ShellAction, type ShellActionKey, type ShellContext } from './ShellChrome'
import { AboutAction } from './AboutAction'
import { ShellContent } from './ShellContent'
import { CreateRecord, PreviewUserChoice } from './ShellForms'
import { ShellViews } from './ShellViews'
import { administrator, useShellViews, type PreviewUser } from './shell-views'
import { ShellSettings } from './ShellSettings'
import { ShellLayout, useShellMenu, type ShellMenuGroup } from './ShellSidebar'
import { searchLabels, type ObjectKey, type SearchRecord } from './search-data'
import { useShellRecords } from './shell-records'
import { lists, objects, firstObject, sectionOf, sources, useShellLabels, type CalendarSource } from './shell-labels'
import { changeSize, initialShell } from './shell-theme'

const icons = {
  deals: IconBriefcase2, contacts: IconUsers, companies: IconBuilding, projects: IconFolderOpen,
  personal: IconUser, team: IconUsersGroup, production: IconHeadphones, externalCalendar: IconCalendarEvent,
}
const sourceGroups = [
  { title: 'lists', items: lists }, { title: 'objects', items: objects },
  { title: 'external', items: ['externalCalendar'] },
] as const

function ActionContent({ action, context }: { action: ShellActionKey; context: ShellContext }) {
  const { t, locale, dark, setLocale, setDark } = context
  switch (action) {
    case 'settings':
      return <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />
    case 'trash': return t('emptyTrash')
    case 'messages': return t('emptyMessages')
    case 'notifications': return t('emptyInbox')
    case 'updates': return <div><p className="mb-1 font-semibold text-content">{t('newSearch')}</p>{t('newSearchDetail')}</div>
  }
}

type Destination = { current: ObjectKey; record?: string; results?: string }

export function ShellPreview({ initialLocale = 'ru', onCommand }: {
  initialLocale?: InterfaceLocale
  onCommand?: (command: 'import' | 'export' | 'signOut') => void
}) {
  const [locale, setLocale] = useState(initialLocale)
  const [dark, setDark] = useState(false)
  const [sizes, setSizes] = useState(initialShell.sizes)
  const [updates, setUpdates] = useState(initialShell.updates)
  const settings = { sizes, updates, ...usePreviewColors() }
  const menu = useShellMenu()
  const { closeOverlay, setCollapsed } = menu
  const [enabled, setEnabled] = useState<readonly CalendarSource[]>(sources)
  const [{ current, record, results }, navigate] = useState<Destination>({ current: 'deals' })
  const t = useShellLabels(locale)
  const section = sectionOf(current)
  const [viewer, setViewer] = useState<PreviewUser>(administrator)
  const [profile, showProfile] = useState(false)
  const [creating, setCreating] = useState(false)
  const [searching, setSearching] = useState(false)
  const [queries, setQueries] = useState<Record<string, string>>({})
  const samples = useShellRecords(locale)
  const views = useShellViews(current, viewer)
  const scope = current + '/' + viewer + '/' + views.view.id
  const query = queries[scope] ?? ''
  const collection = !record && !results && current !== 'calendar'
  const { records } = samples
  const selected = records.find(item => item.id === record)
  const context = { t, dark, locale, setDark, setLocale, viewer, setViewer }
  const name = searchLabels(locale)(viewer)

  const show = useCallback((next: Destination) => {
    setSearching(false)
    navigate(next)
    closeOverlay()
  }, [closeOverlay])
  const open = useCallback((row: SearchRecord) => show({ current: row.object, record: row.id }), [show])
  const showObject = (key: ObjectKey) => show({ current: key })

  function create(title: string, detail: string) {
    const row = samples.create(current, title, detail)
    setCreating(false)
    open(row)
  }

  const content = <ShellContent context={context} current={current} selected={selected} results={results} query={query}
    samples={samples} enabled={enabled} open={open} views={views} />
  const heading = selected?.title ?? (results ? t('searchResults') + ' · ' + results : t(current))
  const groups: ShellMenuGroup[] = section === 'calendar'
    ? sourceGroups.map(group => ({
      label: t(group.title), items: group.items.map(key => ({
        id: key, label: t(key), icon: icons[key], checked: enabled.includes(key),
        select: () => setEnabled(active => active.includes(key) ? active.filter(item => item !== key) : [...active, key]),
      })),
    }))
    : [{
      label: t(section === 'crm' ? 'objects' : 'lists'),
      items: (section === 'crm' ? objects : lists).map(key => ({
        id: key, label: t(key), icon: icons[key], select: () => showObject(key),
      })),
    }]
  const search = { locale, dark, records, objectLabel: t, onSelect: open, onAll: (query: string) => show({ current, results: query }) }
  const tools = (['notifications', 'updates', 'messages', 'help', 'trash', 'settings'] as const)
    .filter(action => action !== 'updates' || settings.updates)
  const viewActions = <>
    <LocalSearch key={scope} locale={locale} dark={dark} value={query}
      onSearch={value => setQueries(previous => ({ ...previous, [scope]: value }))} />
    <ExchangeActions t={t} dark={dark} onImport={() => onCommand?.('import')} onExport={() => onCommand?.('export')} />
    <ShellActions context={context} onCreate={() => setCreating(true)} createLabel={t('newRecord')} />
  </>
  return (
    <ShellLayout locale={locale} settings={settings} dark={dark} menu={menu}
      rail={<SectionRail t={t} section={section} onSection={key => showObject(firstObject[key])}>
        {tools.map(action => action === 'help'
          ? <AboutAction key={action} t={t} dark={dark} />
          : <ShellAction key={action} action={action} t={t}>
            <ActionContent action={action} context={context} />
          </ShellAction>)}
      </SectionRail>}
      sidebar={{
        search: { label: searchLabels(locale)('global'), open: () => setSearching(true), field: <ShellSearch {...search} /> },
        t, current, groups, setWidth: width => setSizes(previous => changeSize(previous, 'menu', width)),
        account: {
          name, avatar: { initials: avatarInitials(name) },
          content: close => <>
            <span className="truncate font-semibold text-content">{name}</span>
            <AccountActions t={t} dark={dark} profile={<>
              <Button type="button" variant="ghost" className="justify-start [--button-icon:var(--spacing-icon-md)]" aria-expanded={profile} onClick={() => showProfile(!profile)}>
                <IconUser data-icon="inline-start" className="size-icon-md" />{t('profile')}
              </Button>
              {profile && <PreviewUserChoice context={context} value={viewer} change={setViewer} />}
            </>} preferences={<ActionContent context={context} action="settings" />}
              onSignOut={() => { close(); onCommand?.('signOut') }} />
          </>,
        },
      }}
      tools={
        <ShellSettings locale={locale} setLocale={setLocale} dark={dark} setDark={setDark}
          value={settings} onChange={next => {
            if (next.sizes.menu !== settings.sizes.menu) setCollapsed(false)
            setSizes(next.sizes)
            setUpdates(next.updates)
            if (next.colors !== settings.colors || next.roles !== settings.roles) setPreviewColors(next)
          }} />
      }>
      <h1 className="sr-only">{heading}</h1>
      {collection ? (
        <ShellViews key={current} createAction={viewActions} context={context} object={current} views={views}>{content}</ShellViews>
      ) : content}
      {searching && <ShellSearch {...search} close={() => setSearching(false)} />}
      {creating && <CreateRecord context={context} object={current} onCreate={create} onClose={() => setCreating(false)} />}
    </ShellLayout>
  )
}
