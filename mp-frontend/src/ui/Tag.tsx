import { Button } from '@base-ui/react/button'
import type { ComponentPropsWithoutRef, ComponentType, ReactNode } from 'react'
import { ControlAvatar, type AvatarValue } from './ControlAvatar'
import { useControlDisabled } from './ControlGroup'
import { colorAccent } from './catalog-colors'
import { Hint } from './Hint'
import { colorTransition, variants, type State } from './button-preview'
import { controlFrame, iconClass, type ControlAppearance } from './control-appearance'
import { controlSizeClasses, controlSizes, type CompactSize } from './control-size'

export const tagVariants = variants.filter(variant => variant !== 'link')
export type TagVariant = typeof tagVariants[number]
export const tagSizes = ['2xs', ...controlSizes] as const
export const primaryTagVariants = ['subtle', 'soft'] as const
export const tagDefaults = { size: 'xs', radius: 'rounded-md', variant: primaryTagVariants[0] } as const
export type TagShape = 'pill' | 'badge'
export type TagAppearance = Omit<ControlAppearance<TagVariant>, 'size' | 'fontSize' | 'radius' | 'variant'> & {
  variant?: TagVariant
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
  accent?: string
  appearance: TagAppearance
  avatar?: AvatarValue
  leading?: ReactNode
  trailing?: ReactNode
  leadingAction?: Action
  trailingAction?: Action
  iconSize?: CompactSize
  disabled?: boolean
} & (
  | { onClick?: () => void; href?: never }
  | { href?: string; onClick?: never }
)

export function Tag({
  shape, label, accent, appearance, avatar, leading, trailing, leadingAction, trailingAction, iconSize, onClick, href, disabled: disabledProp,
}: TagProps) {
  const disabled = useControlDisabled(disabledProp)
  const { size = tagDefaults.size, fontSize = size, radius = tagDefaults.radius, variant = tagDefaults.variant } = appearance
  const frame = controlFrame({ ...appearance, variant, radius: shape === 'pill' ? 'rounded-full' : radius }, 'button', appearance.state)
  // Solid tags need their contrast ink. Neutral tags have no object accent of their own.
  const linkHover = variant === 'solid' ? '' : appearance.tone === 'content' ? 'link-hover-record-link' : 'link-hover-accent'
  const selected = colorAccent(accent)
  if (selected) frame.style['--color-control-accent'] = selected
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
      className={`tag-frame relative isolate max-w-full cursor-default select-none justify-center align-middle whitespace-nowrap font-medium
      in-data-disabled:data-disabled:opacity-100 ${frame.className} ${controlSizeClasses(size, fontSize, false)}`}>
      {leadingAction && action(leadingAction)}
      {/* A separate hit area keeps both actions independent and avoids nesting buttons. */}
      {onClick && <Button type="button" disabled={disabled} aria-label={label} onClick={onClick}
        className="absolute inset-0 cursor-pointer rounded-[inherit]" />}
      {avatar && <ControlAvatar avatar={avatar} className="h-4/5" />}
      {leading && <span aria-hidden className={`pointer-events-none [&_svg]:size-full ${icon}`}>{leading}</span>}
      {href && !disabled ? (
        <Hint onlyOverflow content={label} trigger={
          <a href={href} data-field-view=""
            className={`truncate cursor-pointer before:absolute before:inset-0 ${linkHover}`}
            onKeyDown={event => {
              // Combobox.Chip redirects Enter to its input and traps Tab on the link.
              if (event.key === 'Enter' || event.key === 'Tab') event.stopPropagation()
            }}>{label}</a>
        } />
      ) : <span className="truncate" aria-hidden={onClick ? true : undefined}>{label}</span>}
      {trailing && <span aria-hidden className={`pointer-events-none [&_svg]:size-full ${icon}`}>{trailing}</span>}
      {trailingAction && action(trailingAction)}
    </span>
  )
}
