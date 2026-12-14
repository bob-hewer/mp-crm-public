import { useCallback, useState } from 'react'
import { setPreviewColors, usePreviewColors } from '../preview-theme'
import {
  IconBriefcase2, IconBuilding, IconCalendarEvent, IconFolderOpen, IconHeadphones, IconUser, IconUsers, IconUsersGroup,
} from '@tabler/icons-react'
import { ShellSearch } from './ShellSearch'
import { InterfaceSettings, type InterfaceLocale } from '../InterfaceSettings'
import { SectionRail, ShellAction, ShellHeader, type Crumb, type ShellActionKey, type ShellContext } from './ShellChrome'
import { ShellContent, type Results } from './ShellContent'
import { CreateRecord, PreviewUserChoice } from './ShellForms'
import { ShellViews } from './ShellViews'
import { administrator, useShellViews, type PreviewUser } from './shell-views'
import { ShellSettings } from './ShellSettings'
import { ShellLayout, useShellMenu, type ShellMenuGroup } from './ShellSidebar'
import type { ObjectKey, SearchRecord } from './search-data'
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
  const { t, viewer, setViewer, locale, dark, setLocale, setDark } = context
  switch (action) {
    case 'account':
    case 'settings':
      return <>
        {action === 'account' && <PreviewUserChoice context={context} value={viewer} change={setViewer} />}
        <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />
      </>
    case 'help': return t('customize')
    case 'trash': return t('emptyTrash')
    case 'messages': return t('emptyMessages')
    case 'notifications': return t('emptyInbox')
    case 'updates': return <div><p className="mb-1 font-semibold text-content">{t('newSearch')}</p>{t('newSearchDetail')}</div>
  }
}

type Destination = { current: ObjectKey; record?: string; results?: Results }

export function ShellPreview({ initialLocale = 'ru' }: { initialLocale?: InterfaceLocale }) {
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
  const [creating, setCreating] = useState(false)
  const samples = useShellRecords(locale)
  const views = useShellViews(current, viewer)
  const collection = !record && !results && current !== 'calendar'
  const { records } = samples
  const selected = records.find(item => item.id === record)
  const context = { t, dark, locale, setDark, setLocale, viewer, setViewer }

  const show = useCallback((next: Destination) => {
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

  const content = <ShellContent context={context} current={current} selected={selected} results={results}
    samples={samples} enabled={enabled} open={open} views={views} />
  const trail: Crumb[] = []
  if (current !== 'calendar') {
    trail.push({ id: 'section', label: t(section), select: () => showObject(firstObject[section]) })
  }
  trail.push({ id: 'object', label: t(current), select: selected || results ? () => showObject(current) : undefined })
  if (selected) trail.push({ id: 'record', label: selected.title })
  if (results) {
    const scope = t(results.scope === 'others' ? 'otherResults' : 'searchResults')
    trail.push({ id: 'results', label: [scope, results.query].filter(Boolean).join(' · ') })
  }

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
  const tools = (['updates', 'messages', 'notifications', 'help', 'trash', 'settings'] as const)
    .filter(action => action !== 'updates' || settings.updates)
  return (
    <ShellLayout locale={locale} settings={settings} dark={dark} menu={menu}
      rail={<SectionRail t={t} section={section} onSection={key => showObject(firstObject[key])}>
        {tools.map(action => <ShellAction key={action} action={action} t={t}>
          <ActionContent action={action} context={context} />
        </ShellAction>)}
      </SectionRail>}
      sidebar={{ t, current, groups, setWidth: width => setSizes(previous => changeSize(previous, 'menu', width)),
        search: compact => <ShellSearch locale={locale} dark={dark} records={records} current={current}
          compact={compact} objectLabel={t} onSelect={open}
          onAll={(scope, query) => show({ current, results: { scope, query } })} /> }}
      tools={
        <ShellSettings locale={locale} setLocale={setLocale} dark={dark} setDark={setDark}
          value={settings} onChange={next => {
            if (next.sizes.menu !== settings.sizes.menu) setCollapsed(false)
            setSizes(next.sizes)
            setUpdates(next.updates)
            if (next.colors !== settings.colors || next.roles !== settings.roles) setPreviewColors(next)
          }} />
      }>
      <ShellHeader context={context} trail={trail} onCreate={() => setCreating(true)}
        account={<ActionContent context={context} action="account" />} />
      {collection ? (
        <ShellViews key={current} context={context} object={current} views={views}>{content}</ShellViews>
      ) : content}
      {creating && <CreateRecord context={context} object={current} onCreate={create} onClose={() => setCreating(false)} />}
    </ShellLayout>
  )
}
