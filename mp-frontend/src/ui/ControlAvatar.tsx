import { Avatar } from '@base-ui/react/avatar'

export type AvatarValue = { src?: string; initials: string }

export function ControlAvatar({ avatar, className }: { avatar: AvatarValue; className: string }) {
  return (
    <Avatar.Root aria-hidden className={`@container pointer-events-none inline-grid aspect-square shrink-0 place-items-center
      overflow-hidden rounded-full bg-current/15 ${className}`}>
      {avatar.src && <Avatar.Image src={avatar.src} alt="" className="size-full object-cover" />}
      <Avatar.Fallback className="translate-y-1/12 text-tag-initials font-semibold leading-none">{avatar.initials}</Avatar.Fallback>
    </Avatar.Root>
  )
}
