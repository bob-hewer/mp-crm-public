import { Combobox } from '@base-ui/react/combobox'
import { IconCheck, IconChevronDown, IconX } from '@tabler/icons-react'
import type { ReactNode, Ref } from 'react'
import { ComboboxPopup, itemClasses } from './ChoiceControls'
import { Tag } from './Tag'
import { controlProps, iconClass, minimumHeight, type ControlAppearance } from './control-appearance'
import { ChoiceContent, useChoiceWidth, type ChoiceWidth } from './ChoiceWidth'
import { useControlDisabled } from './ControlGroup'
import { chipRows, editorRowVariables } from './control-size'
import type { TextSize } from './typography'

type MultiChoiceProps = {
  appearance: ControlAppearance
  label: string
  items: readonly string[]
  itemLabels?: Readonly<Record<string, string>>
  width?: ChoiceWidth
  defaultValue?: string[]
  value?: string[]
  onValueChange?: (value: string[], details: Combobox.Root.ChangeEventDetails) => void
  emptyLabel: string
  removeLabel: string
  placeholder?: string
  arrow?: TextSize | 'none'
  disabled?: boolean
  name?: string
  ref?: Ref<HTMLInputElement>
}

// Both enums and record references use the same wrapping and query insets.
export function MultiChoiceEntry({
  appearance, label, items, width, emptyLabel, placeholder, arrow = appearance.size, ref, children, onFocus,
}: Pick<MultiChoiceProps, 'appearance' | 'label' | 'items' | 'width' | 'emptyLabel' | 'placeholder' | 'arrow' | 'ref'> & {
  children: ReactNode
  onFocus?: () => void
}) {
  const { className, style } = controlProps(appearance, 'input')
  const row = editorRowVariables(appearance.size, appearance.border.line !== 'solid')
  const sizing = useChoiceWidth(width, true)
  const badge = { dark: appearance.dark, border: { line: 'solid' } } as const
  function measureTag(value: string) {
    return (
      <span className="inline-flex gap-1">
        <Tag shape="badge" label={value} appearance={badge} trailing={<IconX />} />
        <span className="w-8" />
      </span>
    )
  }
  return (
    <Combobox.InputGroup style={style}
      className={`${className} ${minimumHeight[appearance.size]} h-auto! ${sizing.className} min-w-0 cursor-text`}>
      <ChoiceContent as="div" auto={sizing.auto} items={items} renderItem={measureTag} fallback={placeholder ?? emptyLabel}>
        {/* A focused query can wrap. At rest it takes only leftover space, including
            cancelling the flex gap after the last chip when the row is full. */}
        <Combobox.Chips aria-label={label} style={row} className={chipRows}>
          {children}
          <Combobox.Input ref={ref} onFocus={onFocus} size={1} aria-label={label} placeholder={placeholder}
            className="min-w-0 flex-1 bg-transparent outline-none not-only:not-focus:-ms-1 focus:min-w-8 placeholder:text-current/60" />
        </Combobox.Chips>
      </ChoiceContent>
      {arrow !== 'none' && (
        <Combobox.Trigger aria-label={label} className="shrink-0 cursor-pointer text-neutral-ink field-idle:opacity-0">
          <IconChevronDown aria-hidden className={iconClass(arrow)} />
        </Combobox.Trigger>
      )}
    </Combobox.InputGroup>
  )
}

export function MultiChoiceControl({
  appearance, label, items, itemLabels, width, emptyLabel, removeLabel, placeholder, arrow = appearance.size, ref, onValueChange, ...root
}: MultiChoiceProps) {
  const badge = { dark: appearance.dark, border: { line: 'solid' } } as const
  const disabled = useControlDisabled(root.disabled)
  const item = itemClasses(appearance)
  const display = (value: string) => itemLabels?.[value] ?? value
  return (
    <Combobox.Root<string, true> multiple items={items} itemToStringLabel={display} autoHighlight {...root} disabled={disabled}
      onValueChange={(next, details) => {
        // Base UI clears a closed combobox on Escape. Leave cancellation to the field.
        if (details.reason === 'escape-key') return details.cancel()
        onValueChange?.(next, details)
      }}>
      <MultiChoiceEntry {...{ appearance, label, items: itemLabels ? items.map(display) : items, width, emptyLabel, placeholder, arrow, ref }}>
        <Combobox.Value>
          {(selected: string[]) => selected.map(value => (
            <Combobox.Chip key={value} className="inline-flex min-h-lh max-w-full items-center rounded-md">
              <Tag shape="badge" label={display(value)} appearance={badge}
                trailingAction={{ label: `${removeLabel} ${display(value)}`, icon: <IconX aria-hidden />, component: Combobox.ChipRemove }} />
            </Combobox.Chip>
          ))}
        </Combobox.Value>
      </MultiChoiceEntry>
      <ComboboxPopup emptyLabel={emptyLabel}>
        <Combobox.List>
          {(value: string) => (
            <Combobox.Item key={value} value={value} className={item}>
              <span className="truncate">{display(value)}</span>
              <Combobox.ItemIndicator className="ms-auto">
                <IconCheck aria-hidden className={iconClass(appearance.size)} />
              </Combobox.ItemIndicator>
            </Combobox.Item>
          )}
        </Combobox.List>
      </ComboboxPopup>
    </Combobox.Root>
  )
}
