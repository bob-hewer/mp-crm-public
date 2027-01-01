import { IconDotsVertical } from '@tabler/icons-react'
import type { ComponentProps } from 'react'
import { Button } from '../components/ui/button'
import { darkEllipsisSurface } from './ActionMenu'

type Props = Omit<ComponentProps<typeof Button>, 'children' | 'className' | 'size' | 'variant'> & {
  'aria-label': string
  className?: string
  compact?: boolean
  ghost?: boolean
}

export function MoreButton({ className = '', compact, ghost, ...props }: Props) {
  const surface = ghost
    ? 'hover:bg-[color-mix(in_oklch,var(--popover),black_12%)] dark:hover:bg-popover'
    : darkEllipsisSurface
  return <Button type="button" {...props} data-more-button="" variant={ghost ? 'ghost' : 'secondary'} size="icon-sm"
    className={`cursor-pointer rounded-full ${compact ? 'size-7' : ''} ${surface} ${className}`}>
    <IconDotsVertical aria-hidden stroke={1.75} />
  </Button>
}
