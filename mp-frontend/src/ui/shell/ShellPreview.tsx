import { useCallback, useEffect, useRef, useState } from 'react'
import { setPreviewColors, usePreviewColors } from '../preview-theme'
import { ControlPortalContext } from '../control-portal'
import type { InterfaceLocale } from '../InterfaceSettings'
import { SectionRail, ShellHeader, type Crumb } from './ShellChrome'
import { ShellContent, type Results } from './ShellContent'
import { CreateRecord } from './ShellForms'
import { ShellViews } from './ShellViews'
import { administrator, useShellViews, type PreviewUser } from './shell-views'
import { ShellSettings } from './ShellSettings'
import { ShellSidebar } from './ShellSidebar'
import type { ObjectKey, SearchRecord } from './search-data'
import { useShellRecords } from './shell-records'
import { firstObject, sectionOf, sources, useShellLabels, type CalendarSource } from './shell-labels'
import { changeSize, initialShell, shellVariables } from './shell-theme'

const narrow = '(width < 48rem)'

type Destination = { current: ObjectKey; record?: string; results?: Results }

export function ShellPreview({ initialLocale = 'ru' }: { initialLocale?: InterfaceLocale }) {
  const [locale, setLocale] = useState(initialLocale)
  const [dark, setDark] = useState(false)
  const [sizes, setSizes] = useState(initialShell.sizes)
  const [updates, setUpdates] = useState(initialShell.updates)
  const settings = { sizes, updates, ...usePreviewColors() }
  const [collapsed, setCollapsed] = useState(() => matchMedia(narrow).matches)
  const [enabled, setEnabled] = useState<readonly CalendarSource[]>(sources)
  const [{ current, record, results }, navigate] = useState<Destination>({ current: 'deals' })
  const portal = useRef<HTMLDivElement>(null)
  const t = useShellLabels(locale)
  const { style } = shellVariables(settings, dark ? 'dark' : 'light')
  const section = sectionOf(current)
  const [viewer, setViewer] = useState<PreviewUser>(administrator)
  const [creating, setCreating] = useState(false)
  const samples = useShellRecords(locale)
  const views = useShellViews(current, viewer)
  const collection = !record && !results && current !== 'calendar'
  const { records } = samples
  const selected = records.find(item => item.id === record)
  const context = { t, dark, locale, setDark, setLocale, viewer, setViewer }

  useEffect(() => {
    const media = matchMedia(narrow)
    const adapt = () => setCollapsed(media.matches)
    media.addEventListener('change', adapt)
    return () => media.removeEventListener('change', adapt)
  }, [])

  const show = useCallback((next: Destination) => {
    navigate(next)
    if (matchMedia(narrow).matches) setCollapsed(true)
  }, [])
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

  return (
    <ControlPortalContext.Provider value={portal}>
      <div lang={locale} style={style}
        className="relative isolate flex h-dvh overflow-hidden bg-page font-sans text-content"
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.defaultPrevented && matchMedia(narrow).matches) setCollapsed(true)
        }}>
        <SectionRail context={context} section={section} updates={settings.updates}
          onSection={key => showObject(firstObject[key])} />
        <div className="relative z-10 h-full shrink-0 max-md:w-(--shell-compact)">
          {!collapsed && <div aria-hidden className="fixed inset-y-0 start-(--shell-rail) end-0 bg-neutral-ink/15 md:hidden"
            onClick={() => setCollapsed(true)} />}
          <ShellSidebar t={t} locale={locale} dark={dark} sizes={settings.sizes}
            setWidth={width => setSizes(previous => changeSize(previous, 'menu', width))}
            collapsed={collapsed} setCollapsed={setCollapsed}
            current={current} showObject={showObject} enabled={enabled}
            toggleSource={source => setEnabled(active => active.includes(source)
              ? active.filter(item => item !== source) : [...active, source])}
            records={records} onSelect={open} onAll={(scope, query) => show({ current, results: { scope, query } })} />
        </div>
        {/* The flush table shares its top border with the bar above it. */}
        <div className="@container flex min-w-0 flex-1 flex-col data-flush:[&_table]:border-t-0"
          data-flush={settings.sizes.gutter === 0 || undefined}>
          <ShellHeader context={context} trail={trail} onCreate={() => setCreating(true)} />
          {collection ? (
            <ShellViews key={current} context={context} object={current} views={views}>{content}</ShellViews>
          ) : content}
          {creating && <CreateRecord context={context} object={current} onCreate={create} onClose={() => setCreating(false)} />}
        </div>
        <ShellSettings locale={locale} setLocale={setLocale} dark={dark} setDark={setDark}
          value={settings} onChange={next => {
            if (next.sizes.menu !== settings.sizes.menu) setCollapsed(false)
            setSizes(next.sizes)
            setUpdates(next.updates)
            if (next.colors !== settings.colors || next.roles !== settings.roles) setPreviewColors(next)
          }} />
        <div className="absolute inset-x-0 top-0" ref={portal} />
      </div>
    </ControlPortalContext.Provider>
  )
}
