import { Combobox } from '@base-ui/react/combobox'
import { Select } from '@base-ui/react/select'
import { IconChevronDown, IconX } from '@tabler/icons-react'
import { useContext, useRef, type FocusEventHandler, type KeyboardEventHandler, type ReactNode, type Ref } from 'react'
import { AddHintIcon } from './ActionControls'
import { Hint } from './Hint'
import { colorTransition } from './button-preview'
import { controlProps, iconClass, smallerSize, squareClass, type ControlAppearance } from './control-appearance'
import { ChoiceContent, popupWidth, useChoiceWidth, type ChoiceWidth } from './ChoiceWidth'
import { GroupSegment, useControlDisabled } from './ControlGroup'
import { ControlPortalContext, popupSurface } from './control-portal'
import { controlSizeClasses } from './control-size'
import { textSize, type TextSize } from './typography'
import { useChoiceCreation, type ChoiceCreation } from './useChoiceCreation'

type ChoiceProps = {
  appearance: ControlAppearance
  label: string
  items: readonly string[]
  width?: ChoiceWidth
  renderItem?: (value: string) => ReactNode
  defaultValue?: string
  value?: string | null
  placeholder?: string
  arrow?: TextSize | 'none'
  emptyLabel: string
  disabled?: boolean
  name?: string
}

const decorated = 'flex min-w-0 items-center overflow-hidden'
export const popup = `${popupWidth} max-h-(--available-height) overflow-auto rounded-md p-1 ${popupSurface}`
export function itemClasses({ size, fontSize }: ControlAppearance) {
  return `flex cursor-pointer items-center rounded ${controlSizeClasses(size, fontSize)} ${colorTransition} data-highlighted:bg-elevated/50 data-selected:font-bold`
}

export function SelectControl({
  appearance, label, items, itemLabels, width, renderItem, arrow = appearance.size, emptyLabel, placeholder,
  triggerClassName = '', renderValue = renderItem, showValueHint = true, finalFocus, ref, ...root
}: ChoiceProps & {
  ref?: Ref<HTMLButtonElement>
  onValueChange?: Select.Root.Props<string>['onValueChange']
  itemLabels?: Readonly<Record<string, string>>
  triggerClassName?: string
  showValueHint?: boolean
  renderValue?: (value: string) => ReactNode
  finalFocus?: Select.Popup.Props['finalFocus']
}) {
  const { className, style } = controlProps(appearance)
  const portal = useContext(ControlPortalContext)
  const disabled = useControlDisabled(root.disabled)
  const item = itemClasses(appearance)
  const sizing = useChoiceWidth(width)
  const display = renderItem ?? (itemLabels && ((value: string) => itemLabels[value] ?? value))
  const anchor = useContext(GroupSegment)?.anchor
  const valueLabel = root.value == null ? undefined : itemLabels?.[root.value]
  // A compact trigger (e.g. FR) needs the full option label even when it fits.
  const description = renderValue !== renderItem ? valueLabel : undefined
  return (
    <Select.Root<string> {...root} items={itemLabels} disabled={disabled}>
      <Hint content={showValueHint ? valueLabel : undefined} onlyOverflow={!description} trigger={
        <Select.Trigger ref={ref} aria-label={label} aria-description={description} style={style}
          className={`${className} ${sizing.className} min-w-0 cursor-pointer justify-between ${triggerClassName}`}>
          <ChoiceContent auto={sizing.auto} items={items} fallback={placeholder ?? emptyLabel} renderItem={display}>
            <Select.Value className={renderValue ? decorated : 'truncate'} placeholder={placeholder}>
              {renderValue && ((value: string | null) => value == null ? placeholder : renderValue(value))}
            </Select.Value>
          </ChoiceContent>
          {arrow !== 'none' && (
            <Select.Icon className="shrink-0 text-neutral-ink field-idle:opacity-0">
              <IconChevronDown aria-hidden className={iconClass(arrow)} />
            </Select.Icon>
          )}
        </Select.Trigger>
      } />
      <Select.Portal container={portal}>
        <Select.Positioner anchor={anchor} alignItemWithTrigger={false} sideOffset={4} className="z-20">
          <Select.Popup className={popup} finalFocus={finalFocus} data-field-enter={finalFocus ? '' : undefined}>
            {items.length === 0 && <div className="p-2 text-sm text-muted">{emptyLabel}</div>}
            {items.map(value => (
              <Select.Item key={value} value={value} label={itemLabels?.[value] ?? value} className={item}>
                <Select.ItemText className={renderItem ? decorated : 'truncate'}>{display ? display(value) : value}</Select.ItemText>
              </Select.Item>
            ))}
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  )
}

export function ComboboxEntry({
  appearance, label, items, width, renderItem, arrow = appearance.size, emptyLabel, placeholder, ref,
  inputId, onFocus, onKeyDown, inputHint, addHint, clearLabel,
}: Pick<ChoiceProps, 'appearance' | 'label' | 'items' | 'width' | 'renderItem' | 'arrow' | 'emptyLabel' | 'placeholder'> & {
  ref?: Ref<HTMLInputElement>
  inputId?: string
  addHint?: boolean
  clearLabel?: string
  inputHint?: string
  onFocus?: FocusEventHandler<HTMLInputElement>
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>
}) {
  const { className, style } = controlProps(appearance, 'input')
  const sizing = useChoiceWidth(width)
  const hint = addHint && placeholder
  const hintClass = hint ? `peer ${textSize[smallerSize(appearance.fontSize)]}` : ''
  function input(decorated: boolean) {
    return <Hint onlyOverflow content={inputHint} trigger={
      <Combobox.Input id={inputId} ref={ref} onFocus={onFocus} onKeyDown={onKeyDown}
        aria-label={label} placeholder={placeholder}
        className={`h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-neutral-ink/75 ${hintClass} ${decorated ? 'not-focus:cursor-default not-focus:opacity-0' : ''}`} />
    } />
  }
  return (
    <Combobox.InputGroup style={style} className={`${className} ${sizing.className} min-w-0 cursor-text`}>
      <ChoiceContent auto={sizing.auto} items={items} renderItem={renderItem} fallback={placeholder ?? emptyLabel}>
        {renderItem ? (
          <Combobox.Value>
            {(value: string | null) => (
              <span className="group relative flex h-full min-w-0 flex-1 items-center">
                {input(value != null)}
                {value != null && (
                  <span aria-hidden className={`pointer-events-none absolute inset-x-0 group-focus-within:hidden ${decorated}`}>
                    {renderItem(value)}
                  </span>
                )}
              </span>
            )}
          </Combobox.Value>
        ) : input(false)}
        {hint && <AddHintIcon appearance={appearance} />}
      </ChoiceContent>
      {clearLabel && <Combobox.Clear aria-label={clearLabel}
        className={`inline-grid shrink-0 cursor-pointer place-items-center text-neutral-ink enabled:hover:bg-current/10 ${appearance.radius} ${squareClass(smallerSize(appearance.size))}`}>
        <IconX aria-hidden className={iconClass(smallerSize(appearance.size))} />
      </Combobox.Clear>}
      {arrow !== 'none' && (
        <Combobox.Trigger aria-label={label} className="shrink-0 cursor-pointer text-neutral-ink field-idle:opacity-0">
          <IconChevronDown aria-hidden className={iconClass(arrow)} />
        </Combobox.Trigger>
      )}
    </Combobox.InputGroup>
  )
}

export function ComboboxPopup({ emptyLabel, children }: { emptyLabel: string; children: ReactNode }) {
  const portal = useContext(ControlPortalContext)
  // Put submenus beside the scrolling popup, inside the positioner. Focus
  // can then move into a relation without dismissing the parent combobox.
  const nested = useRef<HTMLDivElement>(null)
  const anchor = useContext(GroupSegment)?.anchor
  return (
    <Combobox.Portal container={portal}>
      <Combobox.Positioner ref={nested} anchor={anchor} sideOffset={4} className="z-20">
        <Combobox.Popup className={popup}>
          <Combobox.Empty className="p-2 text-sm text-muted empty:hidden">{emptyLabel}</Combobox.Empty>
          <ControlPortalContext.Provider value={nested}>{children}</ControlPortalContext.Provider>
        </Combobox.Popup>
      </Combobox.Positioner>
    </Combobox.Portal>
  )
}

export function ComboboxControl({
  appearance, label, items, width, renderItem, itemDescription, arrow, emptyLabel, placeholder, ref, create, clearLabel, ...root
}: ChoiceProps & {
  ref?: Ref<HTMLInputElement>
  onValueChange?: Combobox.Root.Props<string>['onValueChange']
  create?: ChoiceCreation
  clearLabel?: string
  itemToStringLabel?: (value: string) => string
  itemDescription?: (value: string) => string
  filter?: (value: string, query: string) => boolean
}) {
  const disabled = useControlDisabled(root.disabled)
  const item = itemClasses(appearance)
  const display = root.itemToStringLabel ?? ((key: string) => key)
  const creation = useChoiceCreation(items, display, create)
  // Base UI restores the selected label when items change before the first
  // non-space character. Keep the entered search intact while filtering.
  const inputValue = creation ? creation.query ?? (root.value == null ? '' : display(root.value)) : undefined
  return (
    <Combobox.Root<string> items={items} autoHighlight {...root} {...creation?.root} inputValue={inputValue} disabled={disabled}
      onValueChange={(next, details) => {
        // Clearing the search to type a replacement must not erase the old
        // selection if creation fails. Only the clear button unsets it.
        if (creation && (details.reason === 'input-clear' || details.reason === 'escape-key')) return details.cancel()
        if (!creation?.handle(next)) root.onValueChange?.(next, details)
      }}>
      <ComboboxEntry {...{ appearance, label, items, width, renderItem, arrow, emptyLabel, placeholder, ref, clearLabel }}
        onFocus={creation ? event => event.currentTarget.select() : undefined} />
      <ComboboxPopup emptyLabel={emptyLabel}>
        <Combobox.List>
          {(value: string) => {
            const name = root.itemToStringLabel?.(value) ?? value
            const description = itemDescription?.(value)
            const content = creation?.caption(value) ?? (renderItem ? renderItem(value) : name)
            return <Combobox.Item key={value} value={value} className={description ? item + ' h-auto! py-2!' : item}
              aria-label={description ? name : undefined} aria-description={description}>
              {description ? <span className="grid gap-1 whitespace-normal wrap-anywhere">
                <span>{content}</span>
                <span className="text-xs font-normal text-muted">{description}</span>
              </span> : <span className={renderItem ? decorated : 'truncate'}>{content}</span>}
            </Combobox.Item>
          }}
        </Combobox.List>
      </ComboboxPopup>
    </Combobox.Root>
  )
}
