import { Avatar } from '@base-ui/react/avatar'
import { Button } from '@base-ui/react/button'
import type { ComponentPropsWithoutRef, ComponentType, ReactNode } from 'react'
import { useControlDisabled } from './ControlGroup'
import { colorTransition, type State, type Variant } from './button-preview'
import { controlFrame, iconClass, type ControlAppearance } from './control-appearance'
import { controlSizeClasses, controlSizes, type CompactSize } from './control-size'

export const tagSizes = ['2xs', ...controlSizes] as const
export const primaryTagVariants = ['subtle', 'soft'] as const
export const tagDefaults = { size: 'xs', radius: 'rounded-md', variant: primaryTagVariants[0] } as const
export type TagShape = 'pill' | 'badge'
export type TagAppearance = Omit<ControlAppearance<Variant>, 'size' | 'fontSize' | 'radius' | 'variant'> & {
  variant?: Variant
  state?: State | 'auto'
  size?: CompactSize
  fontSize?: CompactSize
  radius?: ControlAppearance['radius']
}

type Action = { label: string; icon: ReactNode } & (
  | { onClick: () => void; component?: never }
  | { component: ComponentType<ComponentPropsWithoutRef<'button'>>; onClick?: never }
)

export type TagProps = {
  shape: TagShape
  label: string
  appearance: TagAppearance
  avatar?: { src?: string; initials: string }
  leading?: ReactNode
  trailing?: ReactNode
  leadingAction?: Action
  trailingAction?: Action
  iconSize?: CompactSize
  disabled?: boolean
  onClick?: () => void
}

export function Tag({
  shape, label, appearance, avatar, leading, trailing, leadingAction, trailingAction, iconSize, onClick, disabled: disabledProp,
}: TagProps) {
  const disabled = useControlDisabled(disabledProp)
  const { size = tagDefaults.size, fontSize = size, radius = tagDefaults.radius, variant = tagDefaults.variant } = appearance
  const frame = controlFrame({ ...appearance, variant, radius: shape === 'pill' ? 'rounded-full' : radius }, 'button', appearance.state)
  const link = variant === 'link' ? 'underline underline-offset-2' : ''
  const icon = iconClass(iconSize ?? tagSizes[Math.max(0, tagSizes.indexOf(size) - 1)])

  function action(item: Action) {
    const ActionButton = item.component ?? Button
    return (
      <ActionButton type="button" disabled={disabled} aria-label={item.label} onClick={item.onClick}
        className={`relative z-1 inline-grid cursor-pointer place-items-center rounded-full ${colorTransition} hover:bg-current/15 active:bg-current/15
          before:absolute before:-inset-0.5 [&_svg]:size-full ${icon}`}>
        {item.icon}
      </ActionButton>
    )
  }

  return (
    <span style={frame.style} data-disabled={disabled ? '' : undefined}
      className={`tag-frame relative isolate max-w-full cursor-default justify-center align-middle whitespace-nowrap font-medium
      in-data-disabled:data-disabled:opacity-100 ${frame.className} ${controlSizeClasses(size, fontSize, false)}`}>
      {leadingAction && action(leadingAction)}
      {/* A separate hit area keeps both actions independent and avoids nesting buttons. */}
      {onClick && <Button type="button" disabled={disabled} aria-label={label} onClick={onClick}
        className="absolute inset-0 cursor-pointer rounded-[inherit]" />}
      {avatar && (
        <Avatar.Root aria-hidden className="@container pointer-events-none inline-grid aspect-square h-4/5 shrink-0 place-items-center
          overflow-hidden rounded-full bg-current/15">
          {avatar.src && <Avatar.Image src={avatar.src} alt="" className="size-full object-cover" />}
          <Avatar.Fallback className="translate-y-1/12 text-tag-initials font-semibold leading-none">{avatar.initials}</Avatar.Fallback>
        </Avatar.Root>
      )}
      {leading && <span aria-hidden className={`pointer-events-none [&_svg]:size-full ${icon}`}>{leading}</span>}
      <span className={`truncate ${link}`} aria-hidden={onClick ? true : undefined}>{label}</span>
      {trailing && <span aria-hidden className={`pointer-events-none [&_svg]:size-full ${icon}`}>{trailing}</span>}
      {trailingAction && action(trailingAction)}
    </span>
  )
}
