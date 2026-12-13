import { Combobox } from '@base-ui/react/combobox'
import { IconArrowRight, IconSearch } from '@tabler/icons-react'
import { useContext, useMemo, useRef, useState } from 'react'
import { InputControl } from '../ActionControls'
import { itemClasses } from '../ChoiceControls'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext, popupSurface } from '../control-portal'
import { filterRecords, searchLabels, type ObjectKey, type SearchRecord } from './search-data'

type Scope = 'current' | 'others'
type Choice = SearchRecord | { id: string; scope: Scope; title: string; count: number }
type Group = { scope: Scope; label: string; items: Choice[] }

type Props = {
  locale: InterfaceLocale
  dark: boolean
  current?: ObjectKey
  records: SearchRecord[]
  objectLabel: (key: ObjectKey) => string
  onSelect: (record: SearchRecord) => void
  onAll: (scope: Scope, query: string) => void
  compact: boolean
}

export function ShellSearch({ locale, dark, current, records, objectLabel, onSelect, onAll, compact }: Props) {
  const t = useMemo(() => searchLabels(locale), [locale])
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const portal = useContext(ControlPortalContext)
  const inputRef = useRef<HTMLInputElement>(null)
  const groups = useMemo(() => {
    const matches = filterRecords(records, query)
    const result: Group[] = []
    function add(scope: Scope, label: string, rows: SearchRecord[]) {
      if (!rows.length) return
      const items: Choice[] = rows.slice(0, 5)
      // Include the action in list navigation so Enter can open all matches.
      items.push({ id: scope, scope, title: t('all'), count: rows.length })
      result.push({ scope, label, items })
    }
    if (current) add('current', objectLabel(current), matches.filter(row => row.object === current))
    add('others', current ? t('others') : t('everywhere'), matches.filter(row => row.object !== current))
    return result
  }, [records, current, query, objectLabel, t])

  const appearance = { ...defaultAppearance, dark, fontSize: 'sm' } as const
  const row = itemClasses(appearance)
  const input = (
    <Combobox.InputGroup className="w-full min-w-0 [--spacing-control-md:var(--shell-search-height)]
      [--color-control-bg:var(--shell-search)] [--color-control-ink:var(--shell-search-text)]
      [--color-surface:var(--shell-search)] [--color-content:var(--shell-search-text)]">
      <Combobox.Input ref={inputRef} onFocus={() => setOpen(true)} render={
        <InputControl label={t('search')} appearance={appearance} leading={<IconSearch />}
          clear={query ? { label: t('clear'), onClear: () => setQuery('') } : undefined} />
      } />
    </Combobox.InputGroup>
  )

  return (
    <Combobox.Root<Choice> items={groups} filter={null} autoHighlight value={null} open={open}
      inputValue={query} onOpenChange={setOpen}
      onInputValueChange={(value, details) => {
        if (details.reason === 'input-change' || details.reason === 'input-clear') setQuery(value)
      }}
      itemToStringLabel={item => item.title} itemToStringValue={item => item.id}
      onValueChange={item => {
        if (!item) return
        if ('scope' in item) onAll(item.scope, query.trim())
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
            <Combobox.Empty className="p-2 text-sm text-muted empty:hidden">{t('empty')}</Combobox.Empty>
            <Combobox.List aria-label={t('search')} className="min-h-0 divide-y divide-divider overflow-auto overscroll-contain [--color-elevated:var(--shell-search-highlight)]">
              {(group: Group) => (
                <Combobox.Group key={group.scope} items={group.items} className="py-1">
                  <Combobox.GroupLabel className="px-2 py-1 text-xs font-semibold text-muted">
                    {group.label}
                  </Combobox.GroupLabel>
                  <Combobox.Collection>
                    {(item: Choice) => 'scope' in item ? (
                      <Combobox.Item key={item.id} value={item} data-search-all={item.scope}
                        className={`${row} px-2! font-medium text-(color:--shell-search-all)`}>
                        {item.title}
                        <span className="tabular-nums">{item.count}</span>
                        <IconArrowRight aria-hidden className="ms-auto" />
                      </Combobox.Item>
                    ) : (
                      <Combobox.Item key={item.id} value={item} data-search-record={item.id}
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
