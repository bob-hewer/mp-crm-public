import { Avatar } from '@base-ui/react/avatar'
import { Button } from '@base-ui/react/button'
import type { ReactNode } from 'react'
import type { State, Variant } from './button-preview'
import { controlFrame, iconClass, type ControlAppearance } from './control-appearance'
import { controlSizeClasses, type CompactSize } from './control-size'

export type TagShape = 'pill' | 'badge'
export type TagAppearance = Omit<ControlAppearance<Variant>, 'size' | 'fontSize' | 'radius'> & {
  state?: State | 'auto'
  size?: CompactSize
  fontSize?: CompactSize
  radius?: ControlAppearance['radius']
}

type Action = { label: string; icon: ReactNode; onClick: () => void }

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
  onClick?: () => void
}

export function Tag({
  shape, label, appearance, avatar, leading, trailing, leadingAction, trailingAction, iconSize, onClick,
}: TagProps) {
  const { size = '2xs', fontSize = size, radius = 'rounded-md' } = appearance
  const frame = controlFrame({ ...appearance, radius: shape === 'pill' ? 'rounded-full' : radius }, 'button', appearance.state)
  const link = appearance.variant === 'link' ? 'underline underline-offset-2' : ''
  const icon = iconClass(iconSize ?? size)

  function action(item: Action) {
    return (
      <Button type="button" aria-label={item.label} onClick={item.onClick}
        className={`relative z-1 inline-grid cursor-pointer place-items-center rounded-full hover:bg-current/15 active:bg-current/25
          before:absolute before:-inset-0.5 [&_svg]:size-full ${icon}`}>
        {item.icon}
      </Button>
    )
  }

  return (
    <span style={frame.style} className={`relative isolate justify-center whitespace-nowrap font-medium
      ${frame.className} ${controlSizeClasses(size, fontSize, false)}`}>
      {leadingAction && action(leadingAction)}
      {/* A separate hit area keeps both actions independent and avoids nesting buttons. */}
      {onClick && <Button type="button" aria-label={label} onClick={onClick}
        className="absolute inset-0 cursor-pointer rounded-[inherit]" />}
      {avatar && (
        <Avatar.Root aria-hidden className="pointer-events-none inline-grid aspect-square h-4/5 shrink-0 place-items-center
          overflow-hidden rounded-full bg-current/15 text-tag-initials font-semibold leading-none">
          {avatar.src && <Avatar.Image src={avatar.src} alt="" className="size-full object-cover" />}
          <Avatar.Fallback>{avatar.initials}</Avatar.Fallback>
        </Avatar.Root>
      )}
      {leading && <span aria-hidden className={`pointer-events-none [&_svg]:size-full ${icon}`}>{leading}</span>}
      <span className={link} aria-hidden={onClick ? true : undefined}>{label}</span>
      {trailing && <span aria-hidden className={`pointer-events-none [&_svg]:size-full ${icon}`}>{trailing}</span>}
      {trailingAction && action(trailingAction)}
    </span>
  )
}
