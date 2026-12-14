import { Combobox } from '@base-ui/react/combobox'
import { IconArrowRight, IconSearch } from '@tabler/icons-react'
import { useContext, useMemo, useRef, useState, type ReactNode } from 'react'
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
  compact: boolean
}

export function ShellSearch(props: Props<SearchRecord>) {
  const [query, setQuery] = useState('')
  const matches = useMemo(() => filterRecords(props.records, query), [props.records, query])
  return <SearchCombobox {...props} records={matches} query={query} setQuery={setQuery} />
}

// Each consumer supplies its own matches. Never filter a server response a second time.
export function SearchCombobox<Row extends Match>({
  locale, dark, current, records, objectLabel, onSelect, onAll, compact, query, setQuery, empty, note,
}: Props<Row> & {
  query: string
  setQuery: (value: string) => void
  empty?: ReactNode
  note?: string
}) {
  const t = useMemo(() => searchLabels(locale), [locale])
  const portal = useContext(ControlPortalContext)
  const inputRef = useRef<HTMLInputElement>(null)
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

  const appearance = { ...defaultAppearance, dark, fontSize: 'sm' } as const
  const row = itemClasses(appearance)
  const input = (
    <Combobox.InputGroup className="w-full min-w-0 [--spacing-control-md:var(--shell-search-height)]
      [--color-control-bg:var(--shell-search)] [--color-control-ink:var(--shell-search-text)]
      [--color-surface:var(--shell-search)] [--color-content:var(--shell-search-text)]">
      {/* Let Base UI open on click, typing or arrow keys. Dialog focus restoration must stay passive. */}
      <Combobox.Input ref={inputRef} render={
        <InputControl label={t('search')} appearance={appearance} leading={<IconSearch />}
          clear={query ? { label: t('clear'), onClear: () => setQuery('') } : undefined} />
      } />
    </Combobox.InputGroup>
  )

  // Base UI determines the trigger's role and tab stop from the initial
  // input placement. Recreate that context when the sidebar changes mode.
  return (
    <Combobox.Root<Choice<Row>> key={compact ? 'popup' : 'inline'} items={groups} filter={null} autoHighlight modal={false} value={null}
      inputValue={query}
      onInputValueChange={(value, details) => {
        if (details.reason === 'input-change' || details.reason === 'input-clear') setQuery(value)
      }}
      itemToStringLabel={item => item.title} itemToStringValue={itemKey}
      onValueChange={item => {
        if (!item) return
        if ('scope' in item) onAll(item.scope, query.trim(), item.rows)
        else onSelect(item)
        setQuery('')
      }}>
      {compact ? (
        <Hint content={t('search')} placement={{ side: 'right' }} trigger={
          <Combobox.Trigger aria-label={t('search')}
            className="grid size-(--shell-menu-button) shrink-0 cursor-pointer place-items-center rounded-md
              transition-colors hover:bg-(--shell-menu-hover) focus-visible:outline-accent data-popup-open:bg-(--shell-menu-active) data-popup-open:text-(--shell-menu-selected)">
            <IconSearch aria-hidden className="size-(--shell-menu-icon)" />
          </Combobox.Trigger>
        } />
      ) : input}
      <Combobox.Portal container={portal}>
        <Combobox.Positioner side={compact ? 'right' : 'bottom'} align="start" sideOffset={6} className="z-20">
          <Combobox.Popup initialFocus={compact ? inputRef : false}
            className={`flex w-(--shell-search-width) max-w-(--available-width) flex-col rounded-lg p-1
              max-h-[min(var(--available-height),var(--shell-search-max-height))] ${popupSurface}`}>
            {compact && <div className="p-1">{input}</div>}
            <Combobox.Empty className="not-empty:p-2 text-sm text-muted">{empty ?? t('empty')}</Combobox.Empty>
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
                        className={`${row} px-2! font-medium text-(color:--shell-search-all)`}>
                        {item.title}
                        <span className="tabular-nums">{item.rows.length}</span>
                        <IconArrowRight aria-hidden className="ms-auto" />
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
