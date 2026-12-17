import { Combobox } from '@base-ui/react/combobox'
import { ContextMenu } from '@base-ui/react/context-menu'
import { IconCheck, IconPalette, IconPencil, IconPlus } from '@tabler/icons-react'
import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ButtonControl } from '../ActionControls'
import { ActionSubmenu } from '../ActionMenu'
import { ComboboxEntry, ComboboxPopup, itemClasses, popup } from '../ChoiceControls'
import { colorIconLabels } from '../ColorIconField'
import type { FieldControl } from '../CrmField'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { RelationCollection, type RelationRecord } from '../RelationControl'
import { CatalogIcon } from '../CatalogIcon'
import { Tag } from '../Tag'
import { catalogColors, colorAccent } from '../catalog-colors'
import { tagLabel, type CatalogOption } from '../catalog-model'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import { useCardChoiceLabels } from './card-choice-messages'

export type CardTag = { id: string; name: string; labels?: CatalogOption['labels']; color?: string; icon?: string; active?: boolean }
type Choice = RelationRecord | { id: null; label: string }
type TagActions = {
  onTagClick?: (id: string) => void
  onTagEdit?: (id: string, patch: { name: string } | { color: string }) => void
}

// Match the catalog's Unicode simple case folding, including both lowercase sigmas.
function tagMatcher(query: string, partial = false) {
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(partial ? literal : '^' + literal + '$', 'iu')
  return (tag: CardTag) => [tag.name, tag.labels?.ru, tag.labels?.en].some(text => text && pattern.test(text.trim()))
}

function TagLabel({ id, label, color, locale, dark, onTagClick, onTagEdit, options, t }: TagActions & {
  id: string; label: string; color?: string; dark: boolean; locale: InterfaceLocale; options: CardTag[]; t: ReturnType<typeof useCardChoiceLabels>
}) {
  const [edit, rename] = useState<{ original: string; value: string }>()
  const name = edit?.value.trim()
  const matches = useMemo(() => name ? tagMatcher(name) : undefined, [name])
  const input = useRef<HTMLInputElement>(null)
  const portal = useContext(ControlPortalContext)
  const trigger = <button type="button" data-field-view="" className="truncate cursor-pointer before:absolute before:inset-0 before:rounded-full"
    onClick={() => onTagClick?.(id)}>{label}</button>
  if (!onTagEdit) return trigger
  const duplicate = !!matches && options.some(tag => tag.id !== id && matches(tag))
  const row = itemClasses({ ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' }) + ' outline-none'
  return <ContextMenu.Root>
    {edit ? <Hint pinned tone="danger" content={duplicate ? t('duplicateTag') : undefined} trigger={
      <input ref={input} autoFocus data-field-view="" data-field-enter="" aria-label={t('tagName')} value={edit.value}
        aria-invalid={duplicate || undefined} onChange={event => rename({ ...edit, value: event.currentTarget.value })}
        className="field-sizing-content min-w-[1ch] max-w-full cursor-text bg-transparent p-0 text-inherit outline-none"
        onFocus={event => event.currentTarget.select()}
        onBlur={() => {
          if (duplicate) return
          rename(undefined)
          // A catalog update in another tab must not turn an untouched name into a write.
          if (name && name !== edit.original && name !== label) onTagEdit(id, { name })
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !['Enter', 'Escape'].includes(event.key)) return
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Escape') rename(undefined)
          else if (!duplicate) event.currentTarget.blur()
        }} />
    } /> : <ContextMenu.Trigger render={trigger} />}
    <ContextMenu.Portal container={portal}>
      <ContextMenu.Positioner className="z-30" collisionPadding={8}>
        <ContextMenu.Popup data-field-view="" data-field-enter="" className={popup + ' outline-none'} finalFocus={() => input.current ?? true}>
          <ContextMenu.Item className={row} onClick={() => rename({ original: label, value: label })}>
            <IconPencil aria-hidden className="size-icon-sm" />{t('renameTag')}
          </ContextMenu.Item>
          <ActionSubmenu dark={dark} label={t('tagColor')} icon={<IconPalette aria-hidden className="size-icon-sm" />}
            items={[{ id: 'colors', content: <TagColors locale={locale} row={row} value={color}
              select={next => onTagEdit(id, { color: next })} /> }]} />
        </ContextMenu.Popup>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  </ContextMenu.Root>
}

function TagColors({ locale, row, value, select }: {
  locale: InterfaceLocale; row: string; value?: string; select: (color: string) => void
}) {
  const colors = colorIconLabels(locale)
  return <ContextMenu.RadioGroup data-field-view="" data-field-enter="" value={value ?? 'neutral'} onValueChange={select}
    className="max-h-80 overflow-y-auto">
    {catalogColors.map(key => <ContextMenu.RadioItem key={key} value={key} closeOnClick className={row}>
      <span className="size-3 rounded-sm border border-divider" style={{ backgroundColor: colorAccent(key) }} />
      <span className="flex-1">{colors(key)}</span>
      <ContextMenu.RadioItemIndicator><IconCheck aria-hidden className="size-icon-sm" /></ContextMenu.RadioItemIndicator>
    </ContextMenu.RadioItem>)}
  </ContextMenu.RadioGroup>
}

export function CardTags({ value, onChange, options, onCreate, locale, dark, control, readOnly, compact = false, onTagClick, onTagEdit }: TagActions & {
  value: string[]
  onChange: (ids: string[]) => void
  options: CardTag[]
  onCreate?: (name: string) => CardTag | void
  locale: InterfaceLocale
  dark: boolean
  control?: FieldControl
  readOnly?: boolean
  compact?: boolean
}) {
  const t = useCardChoiceLabels(locale)
  function record({ id, name, labels }: CardTag): RelationRecord {
    return { id, label: tagLabel({ label: name, labels }, locale), canOpen: true }
  }
  const byId = new Map(options.map(tag => [tag.id, tag]))
  const records = options.filter(tag => tag.active !== false).map(record)
  // Keep historical keys when changing other tags, even while the catalog reloads.
  const values = [...new Set(value)].map(id => record(byId.get(id) ?? { id, name: id }))
  const accent = (id: string) => byId.get(id)?.color
  function leading(id: string) {
    const name = byId.get(id)?.icon
    return name ? <CatalogIcon name={name} /> : undefined
  }
  const [input, setInput] = useState<string | null>(null)
  const query = input?.trim() ?? ''
  const search = useMemo(() => query ? { exact: tagMatcher(query), partial: tagMatcher(query, true) } : undefined, [query])
  const addButton = useRef<HTMLButtonElement>(null)
  const editor = useRef<HTMLInputElement>(null)
  const restoreFocus = useRef(false)
  const editing = input !== null
  useLayoutEffect(() => {
    if (editing) editor.current?.focus()
    else if (restoreFocus.current) addButton.current?.focus()
    restoreFocus.current = false
  }, [editing])

  const appearance = { ...defaultAppearance, dark, size: 'xs', fontSize: 'xs', radius: 'rounded-full', tone: 'accent' } as const
  const pill = { dark, border: defaultAppearance.border, variant: 'soft', tone: 'accent' } as const

  function close(focus: boolean) {
    restoreFocus.current = focus
    setInput(null)
  }

  function entry(candidates: readonly RelationRecord[], add: (tag: RelationRecord) => void) {
    if (input === null) return <Hint content={t('addTag')} trigger={
      <ButtonControl data-field-view="" ref={addButton} appearance={{ ...appearance, tone: 'content' }} leading={<IconPlus />} iconOnly
        label={t('addTag')} className={compact ? 'w-control-sm!' : 'w-control-md!'} onClick={() => setInput('')} />
    } />

    const match = search && options.find(search.exact)
    const exact = match && records.find(tag => tag.id === match.id)
    const linked = exact && !candidates.includes(exact)
    const unavailable = !!match && !exact
    // Enter links an exact match or creates the typed name. Partial matches
    // remain available by arrow key or click below the first option.
    const choices: Choice[] = candidates.filter(tag => {
      if (!search) return true
      const option = byId.get(tag.id)
      return tag !== exact && option && search.partial(option)
    })
    if (query && !exact && !unavailable && onCreate) choices.unshift({ id: null, label: query })
    if (exact && !linked) choices.unshift(exact)

    function choose(choice: Choice | null, details: Combobox.Root.ChangeEventDetails) {
      if (!choice) return
      if (choice.id !== null) {
        // The collection owns the selection. Skip the combobox's single-value
        // fill and close so the next tag can be picked in the same input.
        details.cancel()
        add(choice)
        setInput('')
        return
      }
      // The preview owns local options. The workspace selects the key only
      // after the shared catalog has accepted the name.
      const created = onCreate?.(choice.label)
      if (created) add(record(created))
      close(true)
    }

    return (
      <div data-field-enter="" className="flex w-full min-w-0" onKeyDownCapture={event => {
        // A combobox with no active option otherwise submits the surrounding card.
        if (event.key !== 'Enter') return
        if (event.nativeEvent.isComposing) return event.stopPropagation()
        if (!editor.current?.hasAttribute('aria-activedescendant')) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}>
        <Combobox.Root<Choice> defaultOpen autoHighlight={!linked && !unavailable} items={choices} filter={null}
          inputValue={input} itemToStringLabel={item => item.label}
          onInputValueChange={(next, details) => { if (details.reason === 'input-change') setInput(next) }}
          onValueChange={choose} onOpenChange={(open, details) => {
            if (open) return
            if (details.reason === 'escape-key') close(true)
            if (details.reason === 'outside-press' || details.reason === 'focus-out') close(false)
          }}>
          <ComboboxEntry ref={editor} appearance={appearance} label={t('tagName')} items={[]} arrow="none"
            placeholder={t('tagName')} emptyLabel={t('noTags')} />
          <ComboboxPopup emptyLabel={linked ? t('alreadyLinked') : unavailable ? t('unavailableTag') : query ? t('noMatchingTags') : t('noTags')}>
            <Combobox.List>
              {(item: Choice) => (
                <Combobox.Item key={item.id ?? ''} value={item} className={itemClasses({ ...defaultAppearance, size: 'sm', fontSize: 'sm' })}>
                  {item.id === null ? <span className="truncate">{t('createTag', { name: item.label })}</span>
                    : <Tag shape="pill" label={item.label} accent={accent(item.id)} leading={leading(item.id)} appearance={pill} />}
                </Combobox.Item>
              )}
            </Combobox.List>
          </ComboboxPopup>
        </Combobox.Root>
      </div>
    )
  }

  const pills = {
    label: t('tags'), appearance, presentation: 'pills' as const, compact,
    renderMemberLabel: onTagClick || onTagEdit ? (id: string, label: string) =>
      <TagLabel id={id} label={label} color={accent(id)} t={t} options={options} locale={locale} dark={dark} onTagClick={onTagClick} onTagEdit={onTagEdit} /> : undefined,
    removeLabel: (name: string) => t('removeTag', { name }),
    renderAdd: (candidates: readonly RelationRecord[], add: (tag: RelationRecord) => void) => (
      // The card reserves the editor slot across wraps. On one line the
      // chips can scroll while the plus or editor stays in reach.
      <div className={compact
        ? `flex max-w-full shrink-0 [--spacing-control-xs:var(--spacing-control-2xs)] ${editing ? 'w-32' : ''}`
        : 'flex max-w-[min(100%,8rem)] min-w-0 grow basis-20 items-center'}>
        {entry(candidates, add)}
      </div>
    ),
  }
  return <RelationCollection {...pills} {...control} records={records} values={values} memberAccent={accent} memberIcon={leading} readOnly={readOnly}
    onValuesChange={next => {
      onChange(next.flatMap(tag => tag.id ?? []))
      addButton.current?.focus()
    }} />
}
