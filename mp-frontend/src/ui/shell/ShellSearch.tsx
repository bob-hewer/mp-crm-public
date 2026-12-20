import { Combobox } from '@base-ui/react/combobox'
import { IconArrowRight, IconSearch, IconX } from '@tabler/icons-react'
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ButtonControl, dialogSecondary, InputControl } from '../ActionControls'
import { itemClasses } from '../ChoiceControls'
import type { InterfaceLocale } from '../InterfaceSettings'
import { defaultAppearance } from '../control-appearance'
import { Modal } from '../Modal'
import { filterRecords, searchLabels, type SearchRecord } from './search-data'

type Match = { id: string; object: string; title: string; detail?: string }
export type SettingMatch = { id: string; title: string; detail: string; path?: string }
type Choice<Row> = Row | { title: string; setting: SettingMatch } | { title: string; all: true }

type Props<Row extends Match> = {
  locale: InterfaceLocale
  dark: boolean
  records: Row[]
  objectLabel: (key: Row['object']) => string
  onSelect: (record: Row) => void
  onAll: (query: string, rows: Row[]) => void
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
  const t = useMemo(() => searchLabels(locale), [locale])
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
  return <Modal open onClose={close} title={title}>
    <div className="flex h-[min(var(--shell-search-max-height,30rem),85dvh)] w-[min(48rem,92vw)] flex-col gap-3 p-3">
      {/* Let the dialog focus the first interactive result or search field before the header buttons. */}
      {children}
      <div className="order-first flex items-center justify-between gap-2">
        <h2 className="me-auto truncate font-semibold">{title}</h2>
        {actions}
        <ButtonControl iconOnly label={searchLabels(locale)('close')} appearance={dialogSecondary(dark)}
          leading={<IconX />} onClick={close} />
      </div>
    </div>
  </Modal>
}

export function ShellSearch({ close, ...props }: Props<SearchRecord> & { close: () => void }) {
  const [query, setQuery] = useState('')
  const matches = useMemo(() => query.trim() ? filterRecords(props.records, query) : [], [props.records, query])
  return <SearchDialog locale={props.locale} dark={props.dark} title={searchLabels(props.locale)('global')} close={close}>
    <SearchCombobox {...props} records={matches} query={query} setQuery={setQuery} />
  </SearchDialog>
}

// Each consumer supplies its own matches. Never filter a server response a second time.
export function SearchCombobox<Row extends Match>({
  locale, dark, records, objectLabel, onSelect, onAll, query, setQuery, empty, note, pendingLabel, placeholder, settings,
}: Props<Row> & {
  settings?: { label: string; matches: SettingMatch[]; select: (setting: SettingMatch) => void }
  query: string
  placeholder?: string
  setQuery: (value: string) => void
  empty?: ReactNode
  pendingLabel?: string
  note?: string
}) {
  const t = useMemo(() => searchLabels(locale), [locale])
  const appearance = { ...defaultAppearance, dark, size: 'md', fontSize: 'md' } as const
  const text = query.trim()
  const count = records.length + (settings?.matches.length ?? 0)
  const { rows, parameters, all, choices } = useMemo(() => {
    const rows = records.slice(0, 5)
    const parameters = settings?.matches.slice(0, 5).map(setting => ({ setting, title: setting.title })) ?? []
    const all = count && !pendingLabel ? { all: true as const, title: t('all') } : undefined
    const choices: Choice<Row>[] = [...rows, ...parameters]
    if (all) choices.push(all)
    return { rows, parameters, all, choices }
  }, [records, settings, count, pendingLabel, t])
  const itemKey = (item: Choice<Row>) => 'all' in item ? 'all' : 'setting' in item ?
    'setting:' + item.setting.id : item.object + ':' + item.id
  const row = itemClasses(appearance)
  return (
    <Combobox.Root<Choice<Row>> items={choices} filter={null} autoHighlight inline modal={false} value={null}
      inputValue={query} open={!!text} onInputValueChange={(value, details) => {
        if (details.reason === 'input-change') setQuery(value)
      }}
      itemToStringLabel={item => item.title} itemToStringValue={itemKey}
      onValueChange={item => {
        if (!item) return
        if ('all' in item) onAll(text, records)
        else if ('setting' in item) settings?.select(item.setting)
        else onSelect(item)
      }}>
      <Combobox.InputGroup className="w-full min-w-0">
        <Combobox.Input aria-expanded={!!text} render={
          <InputControl label={t('search')} appearance={appearance} leading={<IconSearch />} placeholder={placeholder ?? t('search')}
            clear={query ? { label: t('clear'), onClear: () => setQuery('') } : undefined} />
        } />
      </Combobox.InputGroup>
      {!!text && <div className="@container flex min-h-0 flex-col wrap-anywhere">
        <Combobox.Empty className={pendingLabel ? 'sr-only' : 'not-empty:p-2 text-sm text-muted'}>{pendingLabel ?? empty ?? t('empty')}</Combobox.Empty>
        {count > 0 && empty}
        <Combobox.Status className="not-empty:p-2 text-sm text-muted">{note}</Combobox.Status>
        <Combobox.List aria-label={t('search')} className="min-h-0 divide-y divide-divider overflow-auto overscroll-contain [--color-elevated:var(--shell-search-highlight)]">
          {rows.map(item =>
            <Combobox.Item key={itemKey(item)} value={item} data-search-record={item.id}
              className={`${row} justify-between px-2!`}>
              <span className="truncate">{item.title}</span>
              <span className="max-w-2/5 truncate text-xs text-muted">{objectLabel(item.object)}</span>
            </Combobox.Item>)}
          {!!settings?.matches.length && <Combobox.Group>
            <Combobox.GroupLabel className="px-2 py-1 text-sm font-semibold">{settings.label}</Combobox.GroupLabel>
            {parameters.map(item => <Combobox.Item key={itemKey(item)} value={item}
              className={`${row} h-auto! flex-col items-start! gap-0! px-2! py-1!`}>
              <span>{item.title}</span>
              <span className="text-xs text-muted">{item.setting.detail}</span>
            </Combobox.Item>)}
          </Combobox.Group>}
          {all && <Combobox.Item key="all" value={all} data-search-all="all"
            className={`${row} px-2! font-medium text-(color:--shell-search-all) @max-[12rem]:h-auto! @max-[12rem]:py-1`}>
            {all.title}
            <span className="tabular-nums">{count}</span>
            <IconArrowRight aria-hidden className="ms-auto @max-[12rem]:hidden" />
          </Combobox.Item>}
        </Combobox.List>
      </div>}
    </Combobox.Root>
  )
}
