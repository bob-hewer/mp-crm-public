import { ComboboxContent } from '../../components/ui/combobox'
import { Combobox } from '@base-ui/react/combobox'
import { IconArrowRight, IconSearch, IconX } from '@tabler/icons-react'
import { useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ButtonControl, dialogSecondary, InputControl } from '../ActionControls'
import { itemClasses } from '../ChoiceControls'
import type { InterfaceLocale } from '../InterfaceSettings'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import { Modal } from '../Modal'
import { filterRecords, searchTerm, useSearchLabels, type SearchRecord } from './search-data'

type Snippet = { before: string; match: string; after: string }
type Match = { id: string; object: string; title: string; detail?: string; snippet?: Snippet }

export function SearchSnippet({ before, match, after }: Snippet) {
  return <span className="block max-w-prose text-xs wrap-anywhere whitespace-normal text-muted">
    {before}<mark className="rounded-sm bg-amber-300/40 font-semibold text-content">{match}</mark>{after}
  </span>
}

export type SettingMatch = { id: string; title: string; detail: string; path?: string }
type Choice<Row> = Row | { title: string; setting: SettingMatch } | { title: string; all: true }

type Props<Row extends Match> = {
  locale: InterfaceLocale
  dark: boolean
  records: Row[]
  objectLabel: (key: Row['object']) => string
  onSelect: (record: Row) => void
  onAll: (query: string) => void
}

function useSearchSegment(dark: boolean, label: string, value: string) {
  const [mode, setMode] = useState<'closed' | 'open' | 'restore'>('closed')
  const input = useRef<HTMLInputElement>(null)
  const expanded = mode === 'open' || !!value.trim()
  useLayoutEffect(() => {
    if (mode === 'open') input.current?.focus({ preventScroll: true })
  }, [mode])
  const trigger = !expanded && <ButtonControl label={label} iconOnly leading={<IconSearch />}
    appearance={dialogSecondary(dark, 'sm')} autoFocus={mode === 'restore'} onClick={() => setMode('open')} />
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
  return { expanded, input, trigger, appearance, close: (restore: boolean) => setMode(restore ? 'restore' : 'closed') }
}

// Keep the same slot mounted through both transitions, including inside ControlGroup.
function SearchSegment({ expanded, children }: { expanded: boolean; children: ReactNode }) {
  return <div className={`flex min-h-control-sm min-w-0 max-w-full items-stretch overflow-clip
    motion-safe:transition-[width] motion-safe:duration-200 motion-safe:ease-out
    ${expanded ? 'w-(--shell-search-width)' : 'w-control-sm'}
    @max-[16rem]:[&_[data-shell=search]_.control-frame>span]:hidden
    @max-[16rem]:[--spacing-inset-sm:--spacing(1)] @max-[16rem]:[--spacing-gutter-sm:--spacing(1)]
    [--color-control-bg:var(--shell-search)] [--color-control-ink:var(--shell-search-text)]
    [--color-surface:var(--shell-search)] [--color-content:var(--shell-search-text)]`}>{children}</div>
}

export function LocalSearch({ dark, locale, value, onSearch }: {
  dark: boolean; locale: InterfaceLocale; value: string; onSearch: (value: string) => void
}) {
  const t = useSearchLabels(locale)
  const { expanded, input, trigger, close, appearance } = useSearchSegment(dark, t('search'), value)
  return <SearchSegment expanded={expanded}>
    {trigger}
    {expanded && <div data-shell="search" className="w-full min-w-0"
      onBlur={event => {
        if (!value.trim() && !event.currentTarget.contains(event.relatedTarget)) close(false)
      }}>
      <InputControl ref={input} label={t('search')} appearance={appearance} leading={<IconSearch />}
        value={value} onChange={event => onSearch(event.target.value)}
        clear={value ? { label: t('clear'), onClear: () => onSearch('') } : undefined}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
          event.preventDefault()
          onSearch('')
          close(true)
        }} />
    </div>}
  </SearchSegment>
}

export function SearchDialog({ dark, locale, title, close, actions, children }: {
  dark: boolean; locale: InterfaceLocale; title: string; close: () => void; actions?: ReactNode; children: ReactNode
}) {
  const t = useSearchLabels(locale)
  return <Modal open onClose={close} title={title}>
    <div className="flex h-[min(var(--shell-search-max-height,30rem),85dvh)] w-[min(48rem,92vw)] max-w-full flex-col gap-3">
      {/* Let the dialog focus the first interactive result or search field before the header buttons. */}
      {children}
      <div className="order-first flex items-center justify-between gap-2">
        <h2 className="me-auto truncate font-semibold">{title}</h2>
        {actions}
        <ButtonControl iconOnly label={t('close')} appearance={dialogSecondary(dark)}
          leading={<IconX />} onClick={close} />
      </div>
    </div>
  </Modal>
}

export function useSearchInput(sidebar: boolean, initial?: string) {
  const [query, setQuery] = useState(initial ?? '')
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    if (initial !== undefined) {
      setQuery(initial)
      setOpen(false)
    }
  }, [initial])
  return { query, setQuery, popup: sidebar ? { open, setOpen } : undefined }
}

export function ShellSearch({ close, ...props }: Props<SearchRecord> & { close?: () => void }) {
  const t = useSearchLabels(props.locale)
  const input = useSearchInput(!close)
  const matches = useMemo(() => input.query.trim() ? filterRecords(props.records, input.query) : [], [props.records, input.query])
  const field = <SearchCombobox {...props} {...input} records={matches} />
  return close ? <SearchDialog locale={props.locale} dark={props.dark} title={t('global')} close={close}>
    {field}
  </SearchDialog> : field
}

// Each consumer supplies its own matches. Never filter a server response a second time.
export function SearchCombobox<Row extends Match>({
  locale, dark, records, objectLabel, onSelect, onAll, query, setQuery, empty, total, pendingLabel, placeholder, settings, popup,
}: Props<Row> & ReturnType<typeof useSearchInput> & {
  settings?: { label: string; matches: SettingMatch[]; select: (setting: SettingMatch) => void }
  placeholder?: string
  empty?: ReactNode
  pendingLabel?: string
  total?: number
}) {
  const t = useSearchLabels(locale)
  const appearance = { ...defaultAppearance, dark, size: popup ? 'sm' : 'md', fontSize: popup ? 'sm' : 'md' } as const
  const portal = useContext(ControlPortalContext)
  const text = query.trim()
  const expanded = !!text && (!popup || popup.open)
  // Base UI tracks the highlighted index. If the user has already reached a
  // setting, append the server response without displacing that choice.
  const [settingsFirst, setSettingsFirst] = useState(false)
  const count = (total ?? records.length) + (settings?.matches.length ?? 0)
  const { rows, parameters, all, choices } = useMemo(() => {
    const reserved = Math.min(2, settings?.matches.length ?? 0)
    const rows = records.slice(0, 10 - reserved)
    const parameters = settings?.matches.slice(0, pendingLabel ? reserved : 10 - rows.length).map(setting => ({ setting, title: setting.title })) ?? []
    const all = count && !pendingLabel ? { all: true as const, title: t('showAll') } : undefined
    const choices: Choice<Row>[] = settingsFirst ? [...parameters, ...rows] : [...rows, ...parameters]
    if (all) choices.push(all)
    return { rows, parameters, all, choices }
  }, [records, settings, settingsFirst, count, pendingLabel, t])
  const itemKey = (item: Choice<Row>) => 'all' in item ? 'all' : 'setting' in item ?
    'setting:' + item.setting.id : item.object + ':' + item.id
  const row = itemClasses(appearance) + ' hover:bg-elevated/50'
  const group = parameters.length > 0 && <Combobox.Group key="settings">
    <Combobox.GroupLabel className="px-2 py-1 text-sm font-semibold">{settings?.label}</Combobox.GroupLabel>
    {parameters.map(item => <Combobox.Item key={itemKey(item)} value={item}
      className={`${row} h-auto! flex-col items-start! gap-0! px-2! py-1!`}>
      <span>{item.title}</span>
      <span className="text-xs text-muted">{item.setting.detail}</span>
    </Combobox.Item>)}
  </Combobox.Group>
  const suggestions = <div className="@container flex min-h-0 flex-col wrap-anywhere">
    <Combobox.Empty className={pendingLabel && !popup ? 'sr-only' : 'not-empty:p-2 text-sm text-muted'}>{pendingLabel ?? empty ?? t('empty')}</Combobox.Empty>
    {count > 0 && empty}
    <Combobox.List aria-label={t('search')} className="min-h-0 divide-y divide-divider overflow-auto overscroll-contain [--color-elevated:var(--shell-search-highlight)]">
      {settingsFirst && group}
      {rows.map(item =>
        <Combobox.Item key={itemKey(item)} value={item} data-search-record={item.id}
          className={`${row} justify-between px-2! ${item.snippet ? 'h-auto! items-start! py-1!' : ''}`}>
          <span className="min-w-0">
            <span className="block truncate">{item.title}</span>
            {item.snippet && <SearchSnippet {...item.snippet} />}
          </span>
          <span className="max-w-2/5 truncate text-xs text-muted">{objectLabel(item.object)}</span>
        </Combobox.Item>)}
      {!settingsFirst && group}
      {all && <Combobox.Item key="all" value={all} data-search-all="all"
        className={`${row} px-2! font-medium text-(color:--shell-search-all) @max-[12rem]:h-auto! @max-[12rem]:py-1`}>
        {all.title}
        <span className="tabular-nums">{count}</span>
        <IconArrowRight aria-hidden className="ms-auto @max-[12rem]:hidden" />
      </Combobox.Item>}
    </Combobox.List>
  </div>
  return (
    <Combobox.Root<Choice<Row>> items={choices} filter={null} highlightItemOnHover={false} inline={!popup} modal={false} value={null}
      inputValue={query} open={expanded} onOpenChange={next => {
        if (!next) setSettingsFirst(false)
        popup?.setOpen(next)
      }}
      onItemHighlighted={(item, details) => {
        if (pendingLabel && item && 'setting' in item && details.reason === 'keyboard') setSettingsFirst(true)
      }}
      onInputValueChange={(value, details) => {
        if (details.reason !== 'input-change') return
        setSettingsFirst(false)
        setQuery(value)
        popup?.setOpen(true)
      }}
      itemToStringLabel={item => item.title} itemToStringValue={itemKey}
      onValueChange={item => {
        if (!item) return
        popup?.setOpen(false)
        if ('all' in item) onAll(text)
        else if ('setting' in item) settings?.select(item.setting)
        else onSelect(item)
      }}>
      <Combobox.InputGroup className="w-full min-w-0 [--color-control-bg:var(--shell-search)] [--color-control-ink:var(--shell-search-text)]">
        <Combobox.Input aria-expanded={expanded} onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.currentTarget.hasAttribute('aria-activedescendant')) return
          if (!searchTerm(text)) return
          event.preventDefault()
          event.preventBaseUIHandler()
          popup?.setOpen(false)
          onAll(text)
        }} render={
          <InputControl label={t(popup ? 'global' : 'search')} appearance={appearance} leading={<IconSearch />}
            placeholder={placeholder ?? t('search')}
            clear={query ? { label: t('clear'), onClear: () => setQuery('') } : undefined} />
        } />
      </Combobox.InputGroup>
      {popup ? <Combobox.Portal container={portal}>
        <Combobox.Positioner align="start" sideOffset={4} className="z-20">
          <ComboboxContent className={`flex max-h-[min(var(--available-height),var(--shell-search-max-height))] w-[min(var(--available-width),var(--shell-search-width))] flex-col p-1`}>
            {suggestions}
          </ComboboxContent>
        </Combobox.Positioner>
      </Combobox.Portal> : expanded && suggestions}
    </Combobox.Root>
  )
}
