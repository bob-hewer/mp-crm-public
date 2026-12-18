import { Combobox } from '@base-ui/react/combobox'
import { IconArrowRight, IconSearch } from '@tabler/icons-react'
import { useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ButtonControl, dialogSecondary, InputControl } from '../ActionControls'
import { itemClasses } from '../ChoiceControls'
import type { InterfaceLocale } from '../InterfaceSettings'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext, popupSurface } from '../control-portal'
import { filterRecords, searchLabels, type SearchRecord } from './search-data'

type Match = { id: string; object: string; title: string; detail?: string }
type Choice<Row> = Row | { title: string; all: true }

type Props<Row extends Match> = {
  locale: InterfaceLocale
  dark: boolean
  current?: Row['object']
  records: Row[]
  objectLabel: (key: Row['object']) => string
  onSelect: (record: Row) => void
  onAll: (query: string, rows: Row[]) => void
}

function useSearchSegment(dark: boolean, label: string) {
  const [mode, setMode] = useState<'closed' | 'open' | 'restore'>('closed')
  const input = useRef<HTMLInputElement>(null)
  const expanded = mode === 'open'
  useLayoutEffect(() => {
    if (expanded) input.current?.focus({ preventScroll: true })
  }, [expanded])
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
  const t = useMemo(() => searchLabels(locale), [locale])
  const { expanded, input, trigger, close, appearance } = useSearchSegment(dark, t('search'))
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

export function ShellSearch({ onSearch, ...props }: Props<SearchRecord> & { onSearch?: (value: string) => void }) {
  const [query, setQuery] = useState('')
  const matches = useMemo(() => query.trim() ? filterRecords(props.records, query) : [], [props.records, query])
  return <SearchCombobox {...props} records={matches} query={query} setQuery={value => { setQuery(value); onSearch?.(value.trim()) }} />
}

// Each consumer supplies its own matches. Never filter a server response a second time.
export function SearchCombobox<Row extends Match>({
  locale, dark, current, records, objectLabel, onSelect, onAll, query, setQuery, empty, note, pendingLabel,
}: Props<Row> & {
  query: string
  setQuery: (value: string) => void
  empty?: ReactNode
  pendingLabel?: string
  note?: string
}) {
  const t = useMemo(() => searchLabels(locale), [locale])
  const portal = useContext(ControlPortalContext)
  const [suggestions, setSuggestions] = useState(false)
  const { expanded, input, trigger, close, appearance } = useSearchSegment(dark, t('search'))
  const text = query.trim()
  // Only the preview excludes the object whose list is already filtering.
  // Keep the full response for the last item, even if every hit was local.
  const choices = useMemo(() => {
    const items: Choice<Row>[] = records.filter(record => record.object !== current).slice(0, 5)
    if (records.length) items.push({ all: true, title: t('all') })
    return items
  }, [records, current, t])
  const itemKey = (item: Choice<Row>) => 'all' in item ? 'all' : item.object + ':' + item.id

  function collapse(restoreFocus: boolean) {
    setSuggestions(false)
    setQuery('')
    close(restoreFocus)
  }

  const row = itemClasses(appearance)
  return (
    <Combobox.Root<Choice<Row>> items={choices} filter={null} autoHighlight modal={false} value={null}
      inputValue={query} open={expanded && !!text && suggestions} onOpenChange={setSuggestions}
      onInputValueChange={(value, details) => {
        // Base UI also emits input-clear when a popup closes without a selection.
        if (details.reason !== 'input-change') return
        setQuery(value)
        setSuggestions(!!value.trim())
      }}
      itemToStringLabel={item => item.title} itemToStringValue={itemKey}
      onValueChange={item => {
        if (!item) return
        if ('all' in item) onAll(text, records)
        else onSelect(item)
        collapse(true)
      }}>
      <SearchSegment expanded={expanded}>
        {trigger}
        {/* Base UI preserves live regions outside the popup, but otherwise hides
            the clear button next to the input. Keep the whole group accessible
            and leave announcements to Combobox.Empty and Combobox.Status. */}
        <Combobox.InputGroup data-shell={expanded ? 'search' : undefined} inert={!expanded} aria-hidden={!expanded} aria-live="off"
          className={expanded ? 'w-full min-w-0' : 'hidden'}
          onBlur={event => {
            if (expanded && !text && !event.currentTarget.contains(event.relatedTarget)) collapse(false)
          }}
          onKeyDown={event => {
            if (event.key !== 'Escape' || (text && suggestions) || event.nativeEvent.isComposing) return
            event.preventDefault()
            collapse(true)
          }}>
          <Combobox.Input ref={input} onFocus={() => setSuggestions(!!text)} render={
            <InputControl label={t('search')} appearance={appearance} leading={<IconSearch />}
              clear={query ? { label: t('clear'), onClear: () => setQuery('') } : undefined} />
          } />
        </Combobox.InputGroup>
      </SearchSegment>
      <Combobox.Portal container={portal}>
        <Combobox.Positioner side="bottom" align="end" sideOffset={6} className="z-20">
          <Combobox.Popup initialFocus={false}
            className={pendingLabel ? 'sr-only' : `@container flex w-(--anchor-width) max-w-(--available-width) flex-col wrap-anywhere rounded-lg p-1
              max-h-[min(var(--available-height),var(--shell-search-max-height))] ${popupSurface}`}>
            <Combobox.Empty className="not-empty:p-2 text-sm text-muted">{pendingLabel ?? empty ?? t('empty')}</Combobox.Empty>
            <Combobox.Status className="not-empty:p-2 text-sm text-muted">{note}</Combobox.Status>
            <Combobox.List aria-label={t('search')} className="min-h-0 divide-y divide-divider overflow-auto overscroll-contain [--color-elevated:var(--shell-search-highlight)]">
              {(item: Choice<Row>) => 'all' in item ? (
                <Combobox.Item key="all" value={item} data-search-all="all"
                  className={`${row} px-2! font-medium text-(color:--shell-search-all) @max-[12rem]:h-auto! @max-[12rem]:py-1`}>
                  {item.title}
                  <span className="tabular-nums">{records.length}</span>
                  <IconArrowRight aria-hidden className="ms-auto @max-[12rem]:hidden" />
                </Combobox.Item>
              ) : (
                <Combobox.Item key={itemKey(item)} value={item} data-search-record={item.id}
                  className={`${row} justify-between px-2!`}>
                  <span className="truncate">{item.title}</span>
                  <span className="max-w-2/5 truncate text-xs text-muted">{objectLabel(item.object)}</span>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  )
}
