import { SelectItem, SelectPopup, SelectTrigger } from '../components/ui/select'
import { ComboboxContent, ComboboxItem } from '../components/ui/combobox'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '../components/ui/input-group'
import { Combobox } from '@base-ui/react/combobox'
import { Select } from '@base-ui/react/select'
import { IconChevronDown, IconX } from '@tabler/icons-react'
import { useContext, useRef, useState, type FocusEventHandler, type KeyboardEventHandler, type ReactNode, type Ref } from 'react'
import { AddHintIcon, ButtonControl, segmentButtonAppearance } from './ActionControls'
import { Hint } from './Hint'
import { colorTransition } from './button-preview'
import { controlProps, defaultAppearance, iconClass, smallerSize, squareClass, type ControlAppearance } from './control-appearance'
import { ChoiceContent, popupWidth, useChoiceWidth, type ChoiceWidth } from './ChoiceWidth'
import { FieldGroup, GroupSegment, useControlDisabled } from './ControlGroup'
import { ControlPortalContext, popupSurface } from './control-portal'
import { controlSizeClasses } from './control-size'
import { useCardField } from './field-edit'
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
  endContent?: ReactNode
  emptyLabel: string
  disabled?: boolean
  name?: string
}

const decorated = 'flex min-w-0 items-center overflow-hidden'

// A plain selector uses the Maia trigger. A CRM entry or compound prefix
// owns its own focus surface, width and optional external arrow.
function useStandardChoice(appearance: ControlAppearance, arrow: TextSize | 'none') {
  const group = useContext(GroupSegment)
  return !group && appearance.variant === 'outline' && appearance.radius === defaultAppearance.radius &&
    appearance.border.width === undefined && !appearance.border.tone && appearance.border.line === 'solid' &&
    !appearance.tone && arrow === appearance.size && appearance.size === 'md' && appearance.fontSize === 'md'
}

export const popup = `${popupWidth} max-h-(--available-height) overflow-auto rounded-2xl p-1 ${popupSurface}`
function rowClasses(size: TextSize, fontSize: TextSize | '15px') {
  return `flex cursor-pointer items-center rounded-xl ${controlSizeClasses(size, fontSize)} ${colorTransition} data-highlighted:bg-maia-accent data-selected:font-semibold`
}
export function itemClasses({ size, fontSize }: ControlAppearance) {
  return rowClasses(size, fontSize)
}

// A selector forming part of a value (country, currency, scheme) keeps
// its own arrow inside the joined prefix.
export function useChoiceAction(appearance: ControlAppearance, label: string, arrow: TextSize | 'none') {
  const group = useContext(GroupSegment)
  const card = useCardField()
  if (!card || arrow === 'none' || (group && !group.detached)) return
  return { appearance: segmentButtonAppearance(appearance), label, iconOnly: true, iconSize: arrow, leading: <IconChevronDown /> }
}

export function ChoiceActions({ appearance, width, disabled, children, action }: {
  appearance: ControlAppearance
  width?: ChoiceWidth
  disabled: boolean
  children: ReactNode
  action: ReactNode
}) {
  const sizing = useChoiceWidth(width)
  if (!action) return children
  // Keep the popup anchored to both parts and apply the width limit once.
  const parts = <FieldGroup appearance={appearance} growIndex={0} disabled={disabled}>
    <>{children}</>
    {action}
  </FieldGroup>
  return sizing.auto ? <div className={sizing.className}>{parts}</div> : parts
}

function SelectPositioner({ children }: { children: ReactNode }) {
  const anchor = useContext(GroupSegment)?.anchor
  return <Select.Positioner anchor={anchor} alignItemWithTrigger={false} sideOffset={4} className="z-20">
    {children}
  </Select.Positioner>
}

export function SelectControl({
  appearance, label, items, itemLabels, width, renderItem, arrow = appearance.size, emptyLabel, placeholder,
  triggerClassName = '', renderValue = renderItem, showValueHint = true, valueHint, finalFocus, ref, endContent, onOpenChange, ...root
}: ChoiceProps & {
  ref?: Ref<HTMLButtonElement>
  onValueChange?: Select.Root.Props<string>['onValueChange']
  onOpenChange?: Select.Root.Props<string>['onOpenChange']
  itemLabels?: Readonly<Record<string, string>>
  triggerClassName?: string
  showValueHint?: boolean
  valueHint?: string
  renderValue?: (value: string) => ReactNode
  finalFocus?: Select.Popup.Props['finalFocus']
}) {
  const group = useContext(GroupSegment)
  const standard = useStandardChoice(appearance, arrow)
  const portal = useContext(ControlPortalContext)
  const disabled = useControlDisabled(root.disabled)
  const sizing = useChoiceWidth(width)
  const display = renderItem ?? (itemLabels && ((value: string) => itemLabels[value] ?? value))
  const action = useChoiceAction(appearance, label, arrow)
  const [open, setOpen] = useState(false)
  const arrowButton = useRef<HTMLButtonElement>(null)
  const valueLabel = root.value == null ? undefined : itemLabels?.[root.value]
  // A compact trigger (e.g. FR) needs the full option label even when it fits.
  const description = valueHint ?? (renderValue !== renderItem ? valueLabel : undefined)
  const { className, style } = standard && !action ? { className: 'control-frame', style: undefined } : controlProps(appearance)
  const Trigger = standard && !action ? SelectTrigger : Select.Trigger
  const rounded = !group && !action && appearance.variant !== 'none' &&
    (appearance.radius === defaultAppearance.radius || appearance.radius === 'rounded-full')
  const radius = `var(--spacing-control-${appearance.size}) / 2`
  const inset = rounded ? {
    paddingInlineStart: `calc(${radius})`,
    paddingInlineEnd: arrow === 'none' ? `calc(${radius})` : `calc(${radius} - var(--spacing-icon-${arrow}) / 2)`,
  } : undefined
  const frame = action ? 'flex h-full flex-1 items-center bg-transparent text-start focus-visible:outline-1 focus-visible:-outline-offset-1' : `${className} ${sizing.className}`
  const trigger = <Hint content={showValueHint ? description ?? valueLabel : undefined} onlyOverflow={!description} trigger={
    <Trigger ref={ref} aria-label={label} aria-description={description} style={action ? undefined : { ...style, ...inset }}
      {...(standard && !action ? { size: 'sm' as const } : {})}
      className={`${frame} min-w-0 cursor-pointer justify-between ${triggerClassName}`}>
      <ChoiceContent auto={sizing.auto} items={items} fallback={placeholder ?? emptyLabel} renderItem={display}>
        <Select.Value className={renderValue ? decorated : 'truncate'} placeholder={placeholder}>
          {renderValue && ((value: string | null) => value == null ? placeholder : renderValue(value))}
        </Select.Value>
      </ChoiceContent>
      {!standard && !action && arrow !== 'none' && (
        <Select.Icon className="shrink-0 text-neutral-ink field-idle:opacity-0">
          <IconChevronDown aria-hidden className={iconClass(arrow)} />
        </Select.Icon>
      )}
    </Trigger>
  } />
  return (
    <Select.Root<string> {...root} items={itemLabels} disabled={disabled} modal={!action}
      open={action ? open : undefined} onOpenChange={action ? (next, details) => {
        // The extra button is outside Base UI's trigger. Let its own click
        // close the menu once, even when pointer-down happens outside.
        if (details.reason === 'outside-press' && details.event.target instanceof Node &&
          arrowButton.current?.contains(details.event.target)) return details.cancel()
        setOpen(next)
        onOpenChange?.(next, details)
      } : onOpenChange}>
      <ChoiceActions {...{ appearance, width, disabled }} action={action &&
        <ButtonControl {...action} ref={arrowButton} tabIndex={-1} aria-expanded={open} aria-haspopup="listbox" onClick={() => setOpen(!open)} />}>
        {action ? <div style={style} className={`${className} w-full min-w-0`} data-disabled={disabled ? '' : undefined}>
          {trigger}{endContent}
        </div> : trigger}
        <Select.Portal container={portal}>
          <SelectPositioner>
            <SelectPopup className={popupWidth} finalFocus={finalFocus} data-field-enter={finalFocus ? '' : undefined}>
              {items.length === 0 && <div className="p-2 text-sm text-muted">{emptyLabel}</div>}
              {items.map(value => (
                <SelectItem key={value} value={value} label={itemLabels?.[value] ?? value}>
                  <span className={renderItem ? decorated : 'truncate'}>{display ? display(value) : value}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </SelectPositioner>
        </Select.Portal>
      </ChoiceActions>
    </Select.Root>
  )
}

export function ComboboxEntry({
  appearance, label, items, width, renderItem, arrow = appearance.size, emptyLabel, placeholder, ref,
  inputId, onFocus, onKeyDown, inputHint, addHint, clearLabel, endContent,
}: Pick<ChoiceProps, 'appearance' | 'label' | 'items' | 'width' | 'renderItem' | 'arrow' | 'emptyLabel' | 'placeholder' | 'endContent'> & {
  ref?: Ref<HTMLInputElement>
  inputId?: string
  addHint?: boolean
  clearLabel?: string
  inputHint?: string
  onFocus?: FocusEventHandler<HTMLInputElement>
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>
}) {
  const standard = useStandardChoice(appearance, arrow) && !renderItem && !inputHint && !addHint && !endContent && !clearLabel
  const sizing = useChoiceWidth(width)
  if (standard) return (
    <Combobox.InputGroup render={<InputGroup className={`control-frame h-8 ${sizing.className}`} />}>
      <ChoiceContent auto={sizing.auto} items={items} fallback={placeholder ?? emptyLabel}>
        <Combobox.Input id={inputId} ref={ref} aria-label={label} placeholder={placeholder} onFocus={onFocus} onKeyDown={onKeyDown}
          render={<InputGroupInput className="h-full" />} />
      </ChoiceContent>
      <InputGroupAddon align="inline-end">
        <Combobox.Trigger aria-label={label} render={<InputGroupButton size="icon-xs" />}>
          <IconChevronDown aria-hidden className="size-4 text-muted-foreground" />
        </Combobox.Trigger>
      </InputGroupAddon>
    </Combobox.InputGroup>
  )
  const { className, style } = controlProps(appearance, 'input')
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
      {endContent}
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
        <ComboboxContent className={popupWidth}>
          <Combobox.Empty className="p-2 text-sm text-muted empty:hidden">{emptyLabel}</Combobox.Empty>
          <ControlPortalContext.Provider value={nested}>{children}</ControlPortalContext.Provider>
        </ComboboxContent>
      </Combobox.Positioner>
    </Combobox.Portal>
  )
}

export function ComboboxControl({
  appearance, label, items, width, renderItem, itemDescription, arrow = appearance.size, emptyLabel, placeholder, ref, create, clearLabel, endContent, ...root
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
  const display = root.itemToStringLabel ?? ((key: string) => key)
  const action = useChoiceAction(appearance, label, arrow)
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
      <ChoiceActions {...{ appearance, width, disabled }} action={action && <Combobox.Trigger render={<ButtonControl {...action} />} />}>
        <ComboboxEntry {...{ appearance, label, items, width, renderItem, emptyLabel, placeholder, ref, clearLabel, endContent }}
          arrow={action ? 'none' : arrow}
          onFocus={creation ? event => event.currentTarget.select() : undefined} />
        <ComboboxPopup emptyLabel={emptyLabel}>
          <Combobox.List>
            {(value: string) => {
              const name = root.itemToStringLabel?.(value) ?? value
              const description = itemDescription?.(value)
              const content = creation?.caption(value) ?? (renderItem ? renderItem(value) : name)
              return <ComboboxItem key={value} value={value}
                aria-label={description ? name : undefined} aria-description={description}>
                {description ? <span className="grid gap-1 whitespace-normal wrap-anywhere">
                  <span>{content}</span>
                  <span className="text-xs font-normal text-muted">{description}</span>
                </span> : <span className={renderItem ? decorated : 'truncate'}>{content}</span>}
              </ComboboxItem>
            }}
          </Combobox.List>
        </ComboboxPopup>
      </ChoiceActions>
    </Combobox.Root>
  )
}
