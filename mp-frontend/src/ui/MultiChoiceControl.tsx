import { ComboboxItem } from '../components/ui/combobox'
import { Combobox } from '@base-ui/react/combobox'
import { IconChevronDown, IconX } from '@tabler/icons-react'
import { useLayoutEffect, useRef, type ReactNode, type Ref } from 'react'
import { ButtonControl } from './ActionControls'
import { ChoiceActions, ComboboxPopup, useChoiceAction } from './ChoiceControls'
import { Tag } from './Tag'
import { controlProps, iconClass, minimumHeight, type ControlAppearance } from './control-appearance'
import { ChoiceContent, useChoiceWidth, type ChoiceWidth } from './ChoiceWidth'
import { useControlDisabled } from './ControlGroup'
import { chipRows, editorRowVariables } from './control-size'
import { useFieldPresentation } from './field-presentation'
import type { TextSize } from './typography'
import { useChoiceCreation, type ChoiceCreation } from './useChoiceCreation'

type MultiChoiceProps = {
  appearance: ControlAppearance
  label: string
  items: readonly string[]
  leading?: (value: string) => ReactNode
  accent?: (value: string) => string | undefined
  itemLabels?: Readonly<Record<string, string>>
  create?: ChoiceCreation
  width?: ChoiceWidth
  fixedValues?: readonly string[]
  defaultValue?: string[]
  value?: string[]
  onValueChange?: (value: string[], details: Combobox.Root.ChangeEventDetails) => void
  emptyLabel: string
  removeLabel: string
  placeholder?: string
  arrow?: TextSize | 'none'
  endContent?: ReactNode
  disabled?: boolean
  name?: string
  ref?: Ref<HTMLInputElement>
}

export const singleLineTags = `gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain
  [&>:not(input)]:max-w-none [&>:not(input)]:shrink-0`

// Both enums and record references use the same wrapping and query insets.
export function MultiChoiceEntry({
  appearance, label, items, width, emptyLabel, placeholder, arrow = appearance.size, ref, children, onFocus, endContent,
}: Pick<MultiChoiceProps, 'appearance' | 'label' | 'items' | 'width' | 'emptyLabel' | 'placeholder' | 'arrow' | 'ref' | 'endContent'> & {
  children: ReactNode
  onFocus?: () => void
}) {
  const { className, style } = controlProps(appearance, 'input')
  const row = editorRowVariables(appearance.size, appearance.border.line !== 'solid')
  const sizing = useChoiceWidth(width, true)
  const { linear } = useFieldPresentation()
  const viewport = useRef<HTMLDivElement>(null)
  const flow = linear ? `flex min-w-0 flex-auto items-center self-stretch ${singleLineTags}` : chipRows
  const query = linear ? 'min-w-control-md' : 'min-w-0 not-only:not-focus:-ms-1 focus:min-w-8'

  // Keep the query in view when a new chip is inserted before the focused
  // input. Base UI still owns focus and keyboard navigation between chips.
  function revealQuery() {
    const list = viewport.current
    if (linear && list) list.scrollLeft = list.scrollWidth
  }
  useLayoutEffect(() => {
    if (linear && viewport.current?.querySelector('input:focus')) revealQuery()
  })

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
      className={`${className} ${minimumHeight[appearance.size]} ${linear ? '' : 'h-auto!'} ${sizing.className} min-w-0 cursor-text`}>
      <ChoiceContent as="div" auto={sizing.auto} items={items} renderItem={measureTag} fallback={placeholder ?? emptyLabel}>
        <Combobox.Chips ref={viewport} aria-label={label} style={row} className={flow}
          onBlur={event => {
            if (linear && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.scrollLeft = 0
          }}>
          {children}
          <Combobox.Input ref={ref} onFocus={() => { revealQuery(); onFocus?.() }} onInput={revealQuery}
            size={1} aria-label={label} placeholder={placeholder}
            className={`flex-1 bg-transparent outline-none placeholder:text-current/60 ${query}`} />
        </Combobox.Chips>
      </ChoiceContent>
      {endContent}
      {arrow !== 'none' && (
        <Combobox.Trigger aria-label={label} className="shrink-0 cursor-pointer text-neutral-ink field-idle:opacity-0">
          <IconChevronDown aria-hidden className={iconClass(arrow)} />
        </Combobox.Trigger>
      )}
    </Combobox.InputGroup>
  )
}

export function MultiChoiceControl({
  appearance, label, items, fixedValues, itemLabels, leading, accent, width, emptyLabel, removeLabel, placeholder, arrow = appearance.size, ref, onValueChange, create, endContent, ...root
}: MultiChoiceProps) {
  const badge = { dark: appearance.dark, border: { line: 'solid' } } as const
  const disabled = useControlDisabled(root.disabled)
  const action = useChoiceAction(appearance, label, arrow)
  const display = (value: string) => itemLabels?.[value] ?? value
  const creation = useChoiceCreation(items, display, create && {
    ...create, unavailable: [...(create.unavailable ?? []), ...(root.value?.map(display) ?? [])],
  })
  function itemIcon(value: string) {
    const glyph = leading?.(value)
    return glyph && <span aria-hidden className="size-icon-sm shrink-0 [&_svg]:size-full">{glyph}</span>
  }
  return (
    <Combobox.Root<string, true> multiple items={items} itemToStringLabel={display} autoHighlight {...root} {...creation?.root} disabled={disabled}
      onValueChange={(next, details) => {
        // Base UI clears a closed combobox on Escape. Leave cancellation to the field.
        if (details.reason === 'escape-key') return details.cancel()
        // Keyboard deletion can bypass the chip action and disabled list item.
        if (fixedValues?.some(value => !next.includes(value))) return details.cancel()
        if (!creation?.handle(next.at(-1))) onValueChange?.(next, details)
      }}>
      <ChoiceActions {...{ appearance, width, disabled }} action={action && <Combobox.Trigger render={<ButtonControl {...action} />} />}>
        {/* Base UI publishes new chips after the parent render. Reconcile the
            viewport with them so the focused query scrolls into view. */}
        <Combobox.Value>
          {(selected: string[]) => (
            <MultiChoiceEntry {...{ appearance, label, items: itemLabels ? items.map(display) : items, width, emptyLabel, placeholder, endContent, ref }}
              arrow={action ? 'none' : arrow}>
              {selected.map(value => (
                <Combobox.Chip key={value} className="inline-flex min-h-lh max-w-full items-center rounded-md">
                  <Tag shape="badge" label={display(value)} leading={leading?.(value)} accent={accent?.(value)}
                    appearance={accent?.(value) ? { ...badge, tone: 'accent' } : badge}
                    trailingAction={fixedValues?.includes(value) ? undefined : { label: `${removeLabel} ${display(value)}`, icon: <IconX aria-hidden />, component: Combobox.ChipRemove }} />
                </Combobox.Chip>
              ))}
            </MultiChoiceEntry>
          )}
        </Combobox.Value>
        <ComboboxPopup emptyLabel={emptyLabel}>
          <Combobox.List>
            {(value: string) => (
              <ComboboxItem key={value} value={value} disabled={fixedValues?.includes(value)}>
                {itemIcon(value)}
                <span className="truncate">{creation?.caption(value) ?? display(value)}</span>
              </ComboboxItem>
            )}
          </Combobox.List>
        </ComboboxPopup>
      </ChoiceActions>
    </Combobox.Root>
  )
}
