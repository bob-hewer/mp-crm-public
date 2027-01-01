import { Button as ButtonPrimitive } from '@base-ui/react/button'
import { Toggle as TogglePrimitive } from '@base-ui/react/toggle'
import { Input } from '../components/ui/input'
import { Spinner } from '../components/ui/spinner'
import { Toggle } from '../components/ui/toggle'
import { IconPlus, IconX } from '@tabler/icons-react'
import { useContext, useRef, type ComponentProps, type CSSProperties, type ReactNode } from 'react'
import { Button, buttonVariants } from '../components/ui/button'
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
      className={`pointer-events-none inline-flex items-center justify-center [&_svg]:size-full! ${iconClass(size)}`}>
      {children}
    </span>
  )
}

const defaultButtonSize = 'sm'
const collapseClass = {
  '15rem': '@max-[15rem]:icon-action',
  sm: '@max-sm:icon-action',
  xl: '@max-xl:icon-action',
} as const
type ButtonAppearance = Omit<ControlAppearance<Variant>, 'size' | 'fontSize' | 'variant'> & {
  variant?: Variant
  size?: TextSize
  fontSize?: TextSize
}

type ButtonOptions = Adornments & {
  appearance: ButtonAppearance
  iconOnly?: boolean
  /** Collapse to the leading icon, or supply an icon used only while compact. */
  collapse?: { below: keyof typeof collapseClass; icon?: ReactNode }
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
  const { size = group?.size ?? defaultButtonSize, fontSize = size, tone = group?.tone } = appearance
  const variant = appearance.variant ?? (group?.hideDividers ? 'ghost' : 'subtle')
  const shape = iconOnly ? squareClass(size) : ''
  // Keep the CRM renderer for compound field segments, catalog colors
  // and explicitly configured borders. Ordinary actions use Maia directly.
  const custom = (group && !group.detached) || typeof tone === 'object' ||
    appearance.border.tone || appearance.border.width !== undefined ||
    appearance.border.line !== 'solid' || appearance.radius !== defaultAppearance.radius && appearance.radius !== 'rounded-full'
  if (!custom || tone === 'danger') {
    const recipe = {
      variant: tone === 'danger' ? 'destructive' : variant === 'solid' ? 'default'
        : variant === 'soft' || variant === 'subtle' ? 'secondary' : variant,
      size: iconOnly ? null : size === 'xs' ? 'xs' : size === 'sm' || size === 'md' ? 'sm' : size === 'lg' ? 'default' : 'lg',
    } as const
    return {
      recipe, size,
      className: `control-frame cursor-pointer ${buttonHeight[size]} ${textSize[fontSize]} ${shape}`,
      style: recipe.variant === 'ghost' ? { '--opacity-action-normal-fill': '0%' } as CSSProperties : undefined,
    }
  }
  const frame = controlProps({ ...appearance, size, fontSize, tone, variant }, 'button')
  return {
    size, className: [frame.className, shape, 'cursor-pointer justify-center whitespace-nowrap font-medium'].join(' '),
    style: frame.style,
  }
}

// Preserve alignment with adjacent editors, including the compact 28px size.
const buttonHeight = {
  xs: 'h-control-xs', sm: 'h-control-sm', md: 'h-control-md', lg: 'h-control-lg', xl: 'h-control-xl',
  '2xl': 'h-control-2xl', '3xl': 'h-control-3xl', '4xl': 'h-control-4xl', '5xl': 'h-control-5xl',
} satisfies Record<TextSize, string>

function useButtonPresentation({
  appearance, label, leading, trailing, iconOnly = false, iconSize: requestedIconSize,
  loading, disabled, collapse,
}: ButtonOptions & { disabled?: boolean }) {
  const unavailable = useControlDisabled(disabled || Boolean(loading))
  const frame = useButtonFrame(appearance, iconOnly)
  const iconSize = requestedIconSize ?? frame.size
  const spinner = <Spinner />
  const left = loading === 'left' || loading === 'both' ? spinner : leading
  const right = loading === 'right' || loading === 'both' ? spinner : trailing
  const pill = appearance.variant !== 'link' &&
    (appearance.radius === defaultAppearance.radius || appearance.radius === 'rounded-full')
  const geometry = {
    '--button-height': `var(--spacing-control-${frame.size})`,
    '--button-icon': `var(--spacing-icon-${iconSize})`,
    '--button-border': frame.recipe ? '1px' : appearance.border.line === 'solid' ? '0px' : 'var(--border-width-action)',
  }
  const shape = iconOnly ? 'icon-action' : [pill && 'pill-action', collapse && collapseClass[collapse.below]].filter(Boolean).join(' ')
  const full = <>
    <IconSlot size={iconSize}>{left}</IconSlot>
    {label}
    <IconSlot size={iconSize}>{right}</IconSlot>
  </>
  const icon = <IconSlot size={iconSize}>{loading ? spinner : collapse?.icon || leading || trailing || <IconPlus />}</IconSlot>
  return {
    'data-leading': !!left || undefined,
    'data-trailing': !!right || undefined,
    'aria-label': label,
    'aria-busy': loading ? true : undefined,
    disabled: unavailable,
    frame,
    shape,
    geometry,
    children: iconOnly ? icon : collapse ? <>
      <span data-expanded-action="" className="contents">{full}</span>
      <span data-compact-action="" className="hidden">{icon}</span>
    </> : full,
  }
}

export type ButtonControlProps = Omit<ComponentProps<typeof ButtonPrimitive>, 'children'> & ButtonOptions
export type ToggleControlProps = Omit<ComponentProps<typeof TogglePrimitive>, 'children'> & ButtonOptions & {
  activeTone?: ControlAppearance['tone']
  activeVariant?: Variant
}

export function ButtonControl({
  appearance, label, leading, trailing, iconOnly, iconSize, collapse, loading, disabled, className, style, ...props
}: ButtonControlProps) {
  const { frame, geometry, shape, ...view } = useButtonPresentation({
    appearance, label, leading, trailing, iconOnly, iconSize, collapse, loading, disabled,
  })
  const group = useContext(GroupSegment)
  const Action = frame.recipe ? Button : ButtonPrimitive
  return <Action type="button" {...frame.recipe} {...view} {...props}
    className={state => [
      frame.className, shape, group ? 'field-idle:opacity-0!' : '',
      typeof className === 'function' ? className(state) : className,
    ].join(' ')}
    style={state => ({ ...frame.style, ...geometry, ...(typeof style === 'function' ? style(state) : style) })} />
}

export function ToggleControl({
  appearance, activeTone, activeVariant, label, leading, trailing, iconOnly, iconSize, collapse, loading, disabled, className, style, ...props
}: ToggleControlProps) {
  const { frame, geometry, shape, ...view } = useButtonPresentation({
    appearance, label, leading, trailing, iconOnly, iconSize, collapse, loading, disabled,
  })
  // A segment using the group default keeps that variant when pressed.
  const alternate = appearance.variant === 'soft' || appearance.variant === 'subtle' ? 'solid' : 'soft'
  const active = useButtonFrame({
    ...appearance,
    tone: activeTone ?? appearance.tone,
    variant: activeVariant ?? (appearance.variant ? alternate : undefined),
  }, iconOnly)
  if (!activeTone && !activeVariant && (frame.recipe?.variant === 'ghost' || frame.recipe?.variant === 'outline')) {
    return <Toggle {...view} {...props} variant={frame.recipe.variant === 'outline' ? 'outline' : 'default'}
      size={iconOnly ? null : 'sm'}
      className={state => [frame.className, shape, state.pressed ? '' : 'field-idle:opacity-0!',
        typeof className === 'function' ? className(state) : className].join(' ')}
      style={state => ({
        ...frame.style, ...geometry, '--button-border': frame.recipe?.variant === 'ghost' ? '0px' : '1px',
        ...(typeof style === 'function' ? style(state) : style),
      })} />
  }
  const classes = (look: typeof frame) => [look.recipe && buttonVariants(look.recipe), look.className].join(' ')
  return <TogglePrimitive {...view} {...props}
    className={state => [
      shape, state.pressed ? classes(active) : classes(frame) + ' field-idle:opacity-0!',
      typeof className === 'function' ? className(state) : className,
    ].join(' ')}
    style={state => ({
      ...(state.pressed ? active.style : frame.style),
      ...geometry,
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
      <ButtonPrimitive type="button" disabled={disabled || action.disabled} aria-label={action.label} onClick={() => {
        if (action.focusInput && container.current) focusEntry(container.current)
        action.onClick()
      }}
        className={`inline-flex shrink-0 cursor-pointer items-center justify-center text-neutral-ink field-idle:opacity-0
          ${action.disabled ? 'disabled:cursor-default disabled:opacity-40' : ''} ${colorTransition} enabled:hover:bg-current/10 enabled:active:bg-current/10 ${appearance.radius} ${squareClass(actionSize)}`}>
        <IconSlot size={actionSize}>{action.icon}</IconSlot>
      </ButtonPrimitive>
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
  maskHint?: string
  frameClassName?: string
  clear?: ClearEntry
}

export function InputControl({
  appearance, label, leading, trailing, leadingAction, trailingAction, startContent, endContent, className, frameClassName, addHint, maskHint, clear, ...props
}: InputControlProps) {
  const { linear } = useFieldPresentation()
  const entry = useEntryClass()
  const disabled = useControlDisabled(props.disabled)
  const linearWidth = props.value === ''
    ? 'field-sizing-content min-w-segment flex-auto'
    : 'field-sizing-content min-w-0 flex-auto'
  const width = linear ? linearWidth : entry
  const text = maskHint ? String(props.value ?? props.defaultValue ?? '') : ''
  const input = <Input embedded aria-label={label} aria-description={maskHint} {...props} disabled={disabled}
    className={state => [
      maskHint ? 'min-w-0 w-full' : width, 'h-full bg-transparent outline-none placeholder:text-neutral-ink/75',
      addHint && props.placeholder && !props.value ? `peer ${textSize[smallerSize(appearance.fontSize)]}` : '',
      typeof className === 'function' ? className(state) : className,
    ].join(' ')} />
  return (
    <InputFrame appearance={appearance} frameClassName={frameClassName} disabled={disabled} readOnly={props.readOnly} leading={leading} trailing={trailing}
      leadingAction={leadingAction} trailingAction={trailingAction ?? (props.readOnly ? undefined : clearAction(clear, props.value))} startContent={startContent} endContent={endContent}>
      {maskHint ? (
        <span className={`relative h-full tabular-nums ${width}`}>
          {input}
          {/* Mirror only the width already typed. The guide never enters the
              editable value, selection, clipboard or the form's filled state. */}
          {text.length < maskHint.length && <span aria-hidden data-mask-hint=""
            className="absolute inset-0 pointer-events-none select-none overflow-hidden whitespace-pre text-neutral-ink/75">
            <span className="invisible">{text}</span>
            <span className="text-[0.875em]">{maskHint.slice(text.length)}</span>
          </span>}
        </span>
      ) : input}
      {addHint && props.placeholder && <AddHintIcon appearance={appearance} />}
    </InputFrame>
  )
}
