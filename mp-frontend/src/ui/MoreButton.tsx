import { Button } from '@base-ui/react/button'
import { IconDotsVertical } from '@tabler/icons-react'
import type { ComponentProps } from 'react'

type Props = Omit<ComponentProps<typeof Button>, 'children' | 'className'> & {
  'aria-label': string
  className?: string
  iconClassName?: string
}

// Ellipsis triggers keep a narrow hit area. Only the glyph changes on interaction.
export function MoreButton({ className = 'h-control-sm', iconClassName = 'size-icon-sm', ...props }: Props) {
  return (
    <Button {...props} data-more-button="" className={`group/more inline-flex aspect-[1/2] min-w-0 shrink-0 cursor-pointer items-center justify-center
      overflow-clip bg-transparent ${className}`}>
      <IconDotsVertical aria-hidden stroke={1.75} className={`pointer-events-none shrink-0 opacity-60 motion-safe:transition-opacity
        group-hover/more:opacity-100 group-focus-visible/more:opacity-100 group-data-popup-open/more:opacity-100 ${iconClassName}`} />
    </Button>
  )
}
