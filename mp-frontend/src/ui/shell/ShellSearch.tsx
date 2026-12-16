import { Button } from '@base-ui/react/button'
import { Combobox } from '@base-ui/react/combobox'
import { IconArrowRight, IconSearch } from '@tabler/icons-react'
import { useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { InputControl } from '../ActionControls'
import { itemClasses } from '../ChoiceControls'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext, popupSurface } from '../control-portal'
import { filterRecords, searchLabels, type SearchRecord } from './search-data'

type Scope = 'current' | 'others'
type Match = { id: string; object: string; title: string; detail?: string }
type Choice<Row> = Row | { id: string; scope: Scope; title: string; rows: Row[] }
type Group<Row> = { scope: Scope; label: string; items: Choice<Row>[] }

type Props<Row extends Match> = {
  locale: InterfaceLocale
  dark: boolean
  current?: Row['object']
  records: Row[]
  objectLabel: (key: Row['object']) => string
  onSelect: (record: Row) => void
  onAll: (scope: Scope, query: string, rows: Row[]) => void
}

export function ShellSearch(props: Props<SearchRecord>) {
  const [query, setQuery] = useState('')
  const matches = useMemo(() => query.trim() ? filterRecords(props.records, query) : [], [props.records, query])
  return <SearchCombobox {...props} records={matches} query={query} setQuery={setQuery} />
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
  const [mode, setMode] = useState<'closed' | 'open' | 'restore'>('closed')
  const [suggestions, setSuggestions] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const expanded = mode === 'open'
  const text = query.trim()
  useLayoutEffect(() => {
    if (expanded) input.current?.focus({ preventScroll: true })
  }, [expanded])
  const groups = useMemo(() => {
    const result: Group<Row>[] = []
    function add(scope: Scope, label: string, rows: Row[]) {
      if (!rows.length) return
      const items: Choice<Row>[] = rows.slice(0, 5)
      // Include the action in list navigation so Enter can open all matches.
      items.push({ id: scope, scope, title: t('all'), rows })
      result.push({ scope, label, items })
    }
    if (current) add('current', objectLabel(current), records.filter(row => row.object === current))
    add('others', current ? t('others') : t('everywhere'), records.filter(row => row.object !== current))
    return result
  }, [records, current, objectLabel, t])
  const itemKey = (item: Choice<Row>) => 'scope' in item ? item.scope : item.object + ':' + item.id

  function collapse(restoreFocus: boolean) {
    setSuggestions(false)
    setQuery('')
    setMode(restoreFocus ? 'restore' : 'closed')
  }

  // Reserve the input's width so breadcrumb links never receive focus behind it.
  // Hide only after the closing transition, but release focus immediately.
  const size = 'size-(--header-control) max-w-full shrink-0'
  const reveal = expanded
    ? 'motion-safe:transition-[clip-path] motion-safe:[clip-path:inset(-0.25rem)]'
    : 'invisible pointer-events-none motion-safe:transition-[clip-path,visibility] motion-safe:[clip-path:inset(0_0_0_calc(100%-var(--header-control)))]'
  const slot = expanded ? <span aria-hidden className="h-(--header-control) w-(--shell-search-width) max-w-[calc(100%-0.5rem)] shrink-0" /> : (
    <Hint content={t('search')} hoverable={false} placement={{ side: 'bottom' }} trigger={
      <Button aria-label={t('search')} autoFocus={mode === 'restore'} onClick={() => setMode('open')}
        className={`grid ${size} cursor-pointer place-items-center rounded-md hover:bg-(--shell-header-hover) focus-visible:outline-accent`}>
        <IconSearch aria-hidden stroke={1.75} className="size-(--header-glyph)" />
      </Button>
    } />
  )

  const appearance = { ...defaultAppearance, dark, fontSize: 'sm' } as const
  const row = itemClasses(appearance)
  return (
    <Combobox.Root<Choice<Row>> items={groups} filter={null} autoHighlight modal={false} value={null}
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
        if ('scope' in item) onAll(item.scope, text, item.rows)
        else onSelect(item)
        collapse(true)
      }}>
      {slot}
      {/* Base UI preserves live regions outside the popup, but otherwise hides
          the clear button next to the input. Keep the whole group accessible
          and leave announcements to Combobox.Empty and Combobox.Status. */}
      <Combobox.InputGroup data-shell={expanded ? 'search' : undefined} inert={!expanded} aria-hidden={!expanded} aria-live="off"
        className={`absolute end-0 z-10 w-(--shell-search-width) max-w-full bg-(--shell-header-bg)
          motion-safe:duration-150 motion-safe:ease-out ${reveal}
          [--spacing-control-md:min(var(--shell-search-height),var(--shell-header)-var(--shell-border)-0.25rem)]
          @max-[12rem]:bottom-0 @max-[12rem]:[--spacing-control-md:--spacing(5)] @max-[12rem]:[--spacing-control-sm:--spacing(5)]
          @max-[16rem]:[&_.control-frame>span]:hidden
          @max-[16rem]:[--spacing-inset-md:--spacing(1)] @max-[16rem]:[--spacing-gutter-md:--spacing(1)]
          [--color-control-bg:var(--shell-search)] [--color-control-ink:var(--shell-search-text)]
          [--color-surface:var(--shell-search)] [--color-content:var(--shell-search-text)]`}
        onBlur={event => {
          if (expanded && !text && !event.currentTarget.contains(event.relatedTarget)) collapse(false)
        }}
        onKeyDown={event => {
          if (event.key !== 'Escape' || text || event.nativeEvent.isComposing) return
          event.preventDefault()
          collapse(true)
        }}>
        <Combobox.Input ref={input} onFocus={() => setSuggestions(!!text)} render={
          <InputControl label={t('search')} appearance={appearance} leading={<IconSearch />}
            clear={query ? { label: t('clear'), onClear: () => setQuery('') } : undefined} />
        } />
      </Combobox.InputGroup>
      <Combobox.Portal container={portal}>
        <Combobox.Positioner side="bottom" align="end" sideOffset={6} className="z-20">
          <Combobox.Popup initialFocus={false}
            className={pendingLabel ? 'sr-only' : `@container flex w-(--anchor-width) max-w-(--available-width) flex-col wrap-anywhere rounded-lg p-1
              max-h-[min(var(--available-height),var(--shell-search-max-height))] ${popupSurface}`}>
            <Combobox.Empty className="not-empty:p-2 text-sm text-muted">{pendingLabel ?? empty ?? t('empty')}</Combobox.Empty>
            <Combobox.Status className="not-empty:p-2 text-sm text-muted">{note}</Combobox.Status>
            <Combobox.List aria-label={t('search')} className="min-h-0 divide-y divide-divider overflow-auto overscroll-contain [--color-elevated:var(--shell-search-highlight)]">
              {(group: Group<Row>) => (
                <Combobox.Group key={group.scope} items={group.items} className="py-1">
                  <Combobox.GroupLabel className="px-2 py-1 text-xs font-semibold text-muted">
                    {group.label}
                  </Combobox.GroupLabel>
                  <Combobox.Collection>
                    {(item: Choice<Row>) => 'scope' in item ? (
                      <Combobox.Item key={item.id} value={item} data-search-all={item.scope}
                        className={`${row} px-2! font-medium text-(color:--shell-search-all) @max-[12rem]:h-auto! @max-[12rem]:py-1`}>
                        {item.title}
                        <span className="tabular-nums">{item.rows.length}</span>
                        <IconArrowRight aria-hidden className="ms-auto @max-[12rem]:hidden" />
                      </Combobox.Item>
                    ) : (
                      <Combobox.Item key={itemKey(item)} value={item} data-search-record={item.id}
                        className={`${row} justify-between px-2!`}>
                        <span className="truncate">{item.title}</span>
                        <span className="max-w-2/5 truncate text-xs text-muted">
                          {item.object === current ? item.detail : objectLabel(item.object)}
                        </span>
                      </Combobox.Item>
                    )}
                  </Combobox.Collection>
                </Combobox.Group>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  )
}
