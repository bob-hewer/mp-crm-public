import { IconDotsVertical } from '@tabler/icons-react'
import type { ComponentProps } from 'react'
import { Button } from '../components/ui/button'
import { darkEllipsisSurface } from './ActionMenu'

type Props = Omit<ComponentProps<typeof Button>, 'children' | 'className' | 'size' | 'variant'> & {
  'aria-label': string
  className?: string
  compact?: boolean
}

export function MoreButton({ className = '', compact, ...props }: Props) {
  return <Button type="button" {...props} data-more-button="" variant="secondary" size="icon-sm"
    className={`cursor-pointer rounded-full ${compact ? 'size-7' : ''} ${darkEllipsisSurface} ${className}`}>
    <IconDotsVertical aria-hidden stroke={1.75} />
  </Button>
}
