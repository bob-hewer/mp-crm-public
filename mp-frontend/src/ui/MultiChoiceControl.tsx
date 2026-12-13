import { Combobox } from '@base-ui/react/combobox'
import { IconCheck, IconChevronDown, IconX } from '@tabler/icons-react'
import type { Ref } from 'react'
import { ComboboxPopup, itemClasses } from './ChoiceControls'
import { Tag } from './Tag'
import { controlProps, iconClass, minimumHeight, type ControlAppearance } from './control-appearance'
import { ChoiceContent, useChoiceWidth, type ChoiceWidth } from './ChoiceWidth'
import { useControlDisabled } from './ControlGroup'
import { editorInset, editorRowVariables } from './control-size'
import type { TextSize } from './typography'

type MultiChoiceProps = {
  appearance: ControlAppearance
  label: string
  items: readonly string[]
  width?: ChoiceWidth
  defaultValue?: string[]
  value?: string[]
  onValueChange?: (value: string[]) => void
  emptyLabel: string
  removeLabel: string
  placeholder?: string
  arrow?: TextSize | 'none'
  disabled?: boolean
  name?: string
  ref?: Ref<HTMLInputElement>
}

export function MultiChoiceControl({
  appearance, label, items, width, emptyLabel, removeLabel, placeholder, arrow = appearance.size, ref, ...root
}: MultiChoiceProps) {
  const { className, style } = controlProps(appearance, 'input')
  const disabled = useControlDisabled(root.disabled)
  const item = itemClasses(appearance)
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
    <Combobox.Root<string, true> multiple items={items} autoHighlight {...root} disabled={disabled}>
      <Combobox.InputGroup style={style}
        className={`${className} ${minimumHeight[appearance.size]} h-auto! ${sizing.className} min-w-0 cursor-text`}>
        <ChoiceContent as="div" auto={sizing.auto} items={items} renderItem={measureTag} fallback={placeholder ?? emptyLabel}>
          {/* Keep a query-only line as tall as a line of badges, even after wrapping. */}
          <Combobox.Chips aria-label={label} style={row}
            className={`flex min-w-0 flex-1 flex-wrap items-center gap-1 leading-[max(1lh,var(--spacing-control-xs))]
              [--editor-min-inset:--spacing(0.5)] ${editorInset}`}>
            <Combobox.Value>
              {(selected: string[]) => selected.map(value => (
                <Combobox.Chip key={value} className="inline-flex min-h-lh max-w-full items-center rounded-md">
                  <Tag shape="badge" label={value} appearance={badge}
                    trailingAction={{ label: `${removeLabel} ${value}`, icon: <IconX aria-hidden />, component: Combobox.ChipRemove }} />
                </Combobox.Chip>
              ))}
            </Combobox.Value>
            <Combobox.Input ref={ref} size={1} aria-label={label} placeholder={placeholder}
              className="min-w-8 flex-1 bg-transparent outline-none placeholder:text-current/60" />
          </Combobox.Chips>
        </ChoiceContent>
        {arrow !== 'none' && (
          <Combobox.Trigger aria-label={label} className="shrink-0 cursor-pointer text-neutral-ink field-idle:opacity-0">
            <IconChevronDown aria-hidden className={iconClass(arrow)} />
          </Combobox.Trigger>
        )}
      </Combobox.InputGroup>
      <ComboboxPopup emptyLabel={emptyLabel}>
        <Combobox.List>
          {(value: string) => (
            <Combobox.Item key={value} value={value} className={item}>
              <span className="truncate">{value}</span>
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
