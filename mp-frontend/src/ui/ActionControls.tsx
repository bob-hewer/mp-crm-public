import { Button } from '@base-ui/react/button'
import { Toggle } from '@base-ui/react/toggle'
import { Input } from '@base-ui/react/input'
import { IconLoader2, IconPlus, IconX } from '@tabler/icons-react'
import { useContext, useRef, type ComponentProps, type CSSProperties, type ReactNode } from 'react'
import { buttonVariants } from '../components/ui/button'
import { controlSizeClasses } from './control-size'
import { ControlDisabledContext, GroupSegment, useControlDisabled } from './ControlGroup'
import { controlProps, defaultAppearance, iconClass, minimumHeight, readOnlyAppearance, smallerSize, squareClass, type ControlAppearance } from './control-appearance'
import { colorTransition, type Variant } from './button-preview'
import { textSize, type TextSize } from './typography'
import { useFieldPresentation } from './field-presentation'

type Adornments = {
  label: string
  leading?: ReactNode
  trailing?: ReactNode
}

function IconSlot({ children, size }: { children: ReactNode; size: TextSize }) {
  if (!children) return null
  return (
    <span aria-hidden="true"
      className={`pointer-events-none inline-flex items-center justify-center [&_svg]:size-full ${iconClass(size)}`}>
      {children}
    </span>
  )
}

const defaultButtonSize = 'sm'
type ButtonAppearance = Omit<ControlAppearance<Variant>, 'size' | 'fontSize' | 'variant'> & {
  variant?: Variant
  size?: TextSize
  fontSize?: TextSize
}

type ButtonOptions = Adornments & {
  appearance: ButtonAppearance
  iconOnly?: boolean
  iconSize?: TextSize
  loading?: 'left' | 'right' | 'both'
}

export function dialogSecondary(dark: boolean, size: TextSize = 'md') {
  return { ...defaultAppearance, dark, size, fontSize: size, variant: 'subtle', tone: 'content' } as const
}

// Leave the variant to the group unless the action explicitly overrides it.
export function segmentButtonAppearance({ dark, radius, border }: ControlAppearance, action: 'action' | 'remove' = 'action') {
  return { dark, radius, border: { line: border.line }, variant: action === 'remove' ? 'ghost' : undefined } as const
}

function useButtonFrame(appearance: ButtonAppearance, iconOnly?: boolean) {
  const group = useContext(GroupSegment)
  const { size = defaultButtonSize, fontSize = size, tone = group?.tone } = appearance
  const variant = appearance.variant ?? (group?.hideDividers ? 'ghost' : 'subtle')
  const shape = iconOnly ? squareClass(size) : ''
  // CRM keeps its compact size scale, joined edges and explicit catalog colors.
  // The standard actions share Maia's recipes with the registry components.
  const custom = (group && !group.detached) || typeof tone === 'object' || tone === 'danger' ||
    (tone === 'accent' && variant !== 'solid') || appearance.border.tone || appearance.border.width !== undefined ||
    appearance.border.line !== 'solid' || appearance.radius !== defaultAppearance.radius && appearance.radius !== 'rounded-full'
  if (!custom) {
    const recipe = variant === 'solid' ? 'default' : variant === 'soft' || variant === 'subtle' ? 'secondary' : variant
    const classes = buttonVariants({ variant: recipe, size: null })
    return {
      className: `control-frame cursor-pointer ${classes} ${controlSizeClasses(size, fontSize, false)} ${shape}`,
      style: recipe === 'ghost' ? { '--opacity-action-normal-fill': '0%' } as CSSProperties : undefined,
    }
  }
  const frame = controlProps({ ...appearance, size, fontSize, tone, variant }, 'button')
  return {
    className: [frame.className, shape, 'cursor-pointer justify-center whitespace-nowrap font-medium'].join(' '),
    style: frame.style,
  }
}

function useButtonPresentation({
  appearance, label, leading, trailing, iconOnly = false, iconSize = appearance.size ?? defaultButtonSize,
  loading, disabled,
}: ButtonOptions & { disabled?: boolean }) {
  const unavailable = useControlDisabled(disabled || Boolean(loading))
  const frame = useButtonFrame(appearance, iconOnly)
  const spinner = <IconLoader2 className="motion-safe:animate-spin" />
  const left = loading === 'left' || loading === 'both' ? spinner : leading
  const right = loading === 'right' || loading === 'both' ? spinner : trailing
  return {
    'aria-label': label,
    'aria-busy': loading ? true : undefined,
    disabled: unavailable,
    ...frame,
    children: iconOnly ? (
      <IconSlot size={iconSize}>{loading ? spinner : leading || trailing || <IconPlus />}</IconSlot>
    ) : (
      <>
        <IconSlot size={iconSize}>{left}</IconSlot>
        {label}
        <IconSlot size={iconSize}>{right}</IconSlot>
      </>
    ),
  }
}

export type ButtonControlProps = Omit<ComponentProps<typeof Button>, 'children'> & ButtonOptions
export type ToggleControlProps = Omit<ComponentProps<typeof Toggle>, 'children'> & ButtonOptions & {
  activeTone?: ControlAppearance['tone']
  activeVariant?: Variant
}

export function ButtonControl({
  appearance, label, leading, trailing, iconOnly, iconSize, loading, disabled, className, style, ...props
}: ButtonControlProps) {
  const view = useButtonPresentation({ appearance, label, leading, trailing, iconOnly, iconSize, loading, disabled })
  const group = useContext(GroupSegment)
  return <Button type="button" data-slot="button" {...view} {...props}
    className={state => [
      view.className, group ? 'field-idle:opacity-0!' : '',
      typeof className === 'function' ? className(state) : className,
    ].join(' ')}
    style={state => ({ ...view.style, ...(typeof style === 'function' ? style(state) : style) })} />
}

export function ToggleControl({
  appearance, activeTone, activeVariant, label, leading, trailing, iconOnly, iconSize, loading, disabled, className, style, ...props
}: ToggleControlProps) {
  const view = useButtonPresentation({ appearance, label, leading, trailing, iconOnly, iconSize, loading, disabled })
  // A segment using the group default keeps that variant when pressed.
  const alternate = appearance.variant === 'soft' || appearance.variant === 'subtle' ? 'solid' : 'soft'
  const active = useButtonFrame({
    ...appearance,
    tone: activeTone ?? appearance.tone,
    variant: activeVariant ?? (appearance.variant ? alternate : undefined),
  }, iconOnly)
  return <Toggle {...view} {...props}
    className={state => [
      state.pressed ? active.className : view.className + ' field-idle:opacity-0!',
      typeof className === 'function' ? className(state) : className,
    ].join(' ')}
    style={state => ({
      ...(state.pressed ? active.style : view.style),
      ...(typeof style === 'function' ? style(state) : style),
    })} />
}

type InputAction = {
  label: string
  icon: ReactNode
  onClick: () => void
  disabled?: boolean
  focusInput?: boolean
}

export type ClearEntry = { label: string; onClear: () => void }

export function clearAction(clear: ClearEntry | undefined, value: InputControlProps['value']): InputAction | undefined {
  if (!clear) return
  return {
    label: clear.label, icon: <IconX />, onClick: clear.onClear, focusInput: true,
    disabled: value == null || value === '',
  }
}

export type InputFrameProps = Adornments & {
  startContent?: ReactNode
  endContent?: ReactNode
  appearance: ControlAppearance
  leadingAction?: InputAction
  trailingAction?: InputAction
  readOnly?: boolean
  disabled?: boolean
}

export function InputFrame({
  appearance, leading, trailing, leadingAction, trailingAction, startContent, endContent, disabled: disabledProp, readOnly, children, focus, grow, frameClassName,
}: Omit<InputFrameProps, 'label'> & { children: ReactNode; focus?: () => void; grow?: boolean; frameClassName?: string }) {
  const disabled = useControlDisabled(disabledProp)
  const frame = controlProps(readOnly ? readOnlyAppearance(appearance) : appearance, 'input')
  const { placeAction } = useFieldPresentation()
  const container = useRef<HTMLDivElement>(null)
  const height = grow ? `h-auto! ${minimumHeight[appearance.size]}` : ''
  const actionSize = smallerSize(appearance.size)

  function focusEntry(frame: HTMLElement) {
    if (focus) focus()
    else frame.querySelector<HTMLElement>('input, textarea')?.focus()
  }

  function actionButton(action: InputAction) {
    const button = (
      <Button type="button" disabled={disabled || action.disabled} aria-label={action.label} onClick={() => {
        if (action.focusInput && container.current) focusEntry(container.current)
        action.onClick()
      }}
        className={`inline-flex shrink-0 cursor-pointer items-center justify-center text-neutral-ink field-idle:opacity-0
          ${action.disabled ? 'disabled:cursor-default disabled:opacity-40' : ''} ${colorTransition} enabled:hover:bg-current/10 enabled:active:bg-current/10 ${appearance.radius} ${squareClass(actionSize)}`}>
        <IconSlot size={actionSize}>{action.icon}</IconSlot>
      </Button>
    )
    return placeAction ? placeAction('input', squareClass(actionSize), button) : button
  }

  return (
    <div ref={container} style={frame.style} data-disabled={disabled ? '' : undefined}
      className={`${frame.className} ${height} ${frameClassName ?? ''} w-full min-w-0 ${readOnly ? 'cursor-default' : 'cursor-text'} data-disabled:[&_.control-frame]:opacity-100`}
      onClick={event => {
        if (event.target !== event.currentTarget || disabled) return
        focusEntry(event.currentTarget)
      }}>
      <ControlDisabledContext.Provider value={disabled}>
        {leadingAction && actionButton(leadingAction)}
        <IconSlot size={appearance.size}>{leading}</IconSlot>
        {startContent}
        {children}
        {endContent}
        <IconSlot size={appearance.size}>{trailing}</IconSlot>
        {trailingAction && actionButton(trailingAction)}
      </ControlDisabledContext.Provider>
    </div>
  )
}

export function useEntryClass() {
  const compact = useContext(GroupSegment)?.autoWidth
  return `min-w-0 flex-auto ${compact ? 'w-segment' : 'w-entry'}`
}

// Keep the native placeholder and the input's accessible name. The decorative
// plus shares its type scale and disappears as soon as the user starts typing.
export function AddHintIcon({ appearance }: Pick<InputFrameProps, 'appearance'>) {
  return <IconPlus aria-hidden className={`pointer-events-none order-first ms-1 hidden text-neutral-ink/75
    peer-placeholder-shown:inline ${iconClass(smallerSize(appearance.fontSize))}`} />
}

export type InputControlProps = Omit<ComponentProps<typeof Input>, 'children'> & InputFrameProps & {
  addHint?: boolean
  frameClassName?: string
  clear?: ClearEntry
}

export function InputControl({
  appearance, label, leading, trailing, leadingAction, trailingAction, startContent, endContent, className, frameClassName, addHint, clear, ...props
}: InputControlProps) {
  const { linear } = useFieldPresentation()
  const entry = useEntryClass()
  const disabled = useControlDisabled(props.disabled)
  const linearWidth = props.value === ''
    ? 'field-sizing-content min-w-segment flex-auto'
    : 'field-sizing-content min-w-0 flex-auto'
  return (
    <InputFrame appearance={appearance} frameClassName={frameClassName} disabled={disabled} readOnly={props.readOnly} leading={leading} trailing={trailing}
      leadingAction={leadingAction} trailingAction={trailingAction ?? (props.readOnly ? undefined : clearAction(clear, props.value))} startContent={startContent} endContent={endContent}>
      <Input aria-label={label} {...props} disabled={disabled}
        className={state => [
          linear ? linearWidth : entry, 'h-full bg-transparent outline-none placeholder:text-neutral-ink/75',
          addHint && props.placeholder && !props.value ? `peer ${textSize[smallerSize(appearance.fontSize)]}` : '',
          typeof className === 'function' ? className(state) : className,
        ].join(' ')} />
      {addHint && props.placeholder && <AddHintIcon appearance={appearance} />}
    </InputFrame>
  )
}
