import { Combobox } from '@base-ui/react/combobox'
import { IconPlus } from '@tabler/icons-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { ButtonControl } from '../ActionControls'
import { ComboboxEntry, ComboboxPopup, itemClasses } from '../ChoiceControls'
import type { FieldControl } from '../CrmField'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { RelationCollection, type RelationRecord } from '../RelationControl'
import { Tag } from '../Tag'
import { defaultAppearance } from '../control-appearance'
import { useCardChoiceLabels } from './card-choice-messages'

export type CardTag = { id: string; name: string }
type Choice = RelationRecord | { id: null; label: string }

function record({ id, name }: CardTag): RelationRecord {
  return { id, label: name, canOpen: true }
}

export function CardTags({ value, onChange, options, onCreate, locale, dark, control }: {
  value: string[]
  onChange: (ids: string[]) => void
  options: CardTag[]
  onCreate: (name: string) => CardTag
  locale: InterfaceLocale
  dark: boolean
  control?: FieldControl
}) {
  const records = options.map(record)
  const byId = new Map(records.map(tag => [tag.id, tag]))
  const values = [...new Set(value)].flatMap(id => byId.get(id) ?? [])
  const { pills, addButton } = useCardTagOptions({
    locale, dark, records, create: name => record(onCreate(name)),
  })
  return <RelationCollection {...pills} {...control} records={records} values={values}
    onValuesChange={next => {
      onChange(next.flatMap(tag => tag.id ?? []))
      addButton.current?.focus()
    }} />
}

// The preview returns a local choice immediately. The workspace can instead
// open a linked-record dialog, which saves the new tag and membership together.
export function useCardTagOptions({ locale, dark, records, create, search }: {
  locale: InterfaceLocale
  dark: boolean
  records: readonly RelationRecord[]
  create?: (name: string) => RelationRecord | void
  search?: { request: (text: string, object: string) => void; status?: string; empty: string }
}) {
  const t = useCardChoiceLabels(locale)
  const [input, setInput] = useState<string | null>(null)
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

  function edit(text: string) {
    setInput(text)
    search?.request(text, '')
  }

  function entry(candidates: readonly RelationRecord[], add: (tag: RelationRecord) => void) {
    if (input === null) return <Hint content={t('addTag')} trigger={
      <ButtonControl data-field-view="" ref={addButton} appearance={appearance} leading={<IconPlus />} iconOnly
        label={t('addTag')} className="w-8!" onClick={() => edit('')} />
    } />

    const name = input.trim()
    const normalize = (text: string) => text.trim().toLocaleLowerCase(locale)
    const query = normalize(name)
    const exact = records.find(tag => normalize(tag.label) === query)
    const linked = exact && !candidates.includes(exact)
    // Enter links an exact match or creates the typed name. Partial matches
    // remain available by arrow key or click below the first option.
    const choices: Choice[] = search?.status ? [] : candidates.filter(tag => tag !== exact && (search || normalize(tag.label).includes(query)))
    if (!search?.status && name && !exact && create) choices.unshift({ id: null, label: name })
    if (!search?.status && exact && !linked) choices.unshift(exact)

    function choose(choice: Choice | null) {
      if (!choice) return
      const selected = choice.id === null ? create?.(choice.label) : choice
      if (selected) add(selected)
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
        <Combobox.Root<Choice> defaultOpen autoHighlight={!linked} items={choices} filter={null}
          inputValue={input} itemToStringLabel={item => item.label}
          onInputValueChange={(next, details) => { if (details.reason === 'input-change') edit(next) }}
          onValueChange={choose} onOpenChange={(open, details) => {
            if (open) return
            if (details.reason === 'escape-key') close(true)
            if (details.reason === 'outside-press' || details.reason === 'focus-out') close(false)
          }}>
          <ComboboxEntry ref={editor} appearance={appearance} label={t('tagName')} items={[]} arrow="none"
            placeholder={t('tagName')} emptyLabel={t('noTags')} />
          <ComboboxPopup emptyLabel={search?.status ?? (linked ? t('alreadyLinked') : query && search ? search.empty : t('noTags'))}>
            <Combobox.List>
              {(item: Choice) => (
                <Combobox.Item key={item.id ?? ''} value={item} className={itemClasses({ ...defaultAppearance, size: 'sm', fontSize: 'sm' })}>
                  {item.id === null ? <span className="truncate">{t('createTag', { name: item.label })}</span>
                    : <Tag shape="pill" label={item.label} appearance={pill} />}
                </Combobox.Item>
              )}
            </Combobox.List>
          </ComboboxPopup>
        </Combobox.Root>
      </div>
    )
  }

  const pills = {
    label: t('tags'), appearance, presentation: 'pills' as const,
    removeLabel: (name: string) => t('removeTag', { name }),
    renderAdd: (candidates: readonly RelationRecord[], add: (tag: RelationRecord) => void) => (
      // Reserve the same flex item for the plus and the editor so opening a
      // combobox never reflows the chips or moves the next field.
      <div className="flex max-w-[min(100%,8rem)] min-w-0 grow basis-20 items-center">
        {entry(candidates, add)}
      </div>
    ),
  }
  return { pills, addButton }
}
