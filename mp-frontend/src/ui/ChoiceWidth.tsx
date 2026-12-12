import { useContext, type ReactNode } from 'react'
import { GroupSegment } from './ControlGroup'

export type ChoiceWidth = 'auto' | 'full'

export function useChoiceWidth(width?: ChoiceWidth) {
  const segment = useContext(GroupSegment)
  return {
    auto: width === undefined ? Boolean(segment?.autoWidth) : width === 'auto',
    // A group segment already sizes to its contents unless the parent gives it space.
    className: width === 'auto' ? 'w-max max-w-full' : 'w-full',
  }
}

export const popupWidth = 'w-max min-w-(--anchor-width) max-w-(--available-width)'

// Both layers share one grid cell. Only the hidden layer contributes intrinsic
// width. The browser measures the actual typeface, including after a font change.
export function ChoiceContent({ auto, items, renderItem, fallback, children, as: Box = 'span' }: {
  auto: boolean
  items: readonly string[]
  renderItem?: (value: string) => ReactNode
  fallback?: string
  children: ReactNode
  as?: 'span' | 'div'
}) {
  if (!auto) return children
  return (
    <Box className="grid min-w-0 flex-auto grid-cols-1 self-stretch text-start">
      <span aria-hidden inert className="invisible col-start-1 row-start-1 h-0 overflow-hidden whitespace-pre">
        {items.length === 0 ? fallback : renderItem
          ? items.map(item => <span key={item} className="block w-max">{renderItem(item)}</span>)
          : items.join('\n')}
      </span>
      <Box className="col-start-1 row-start-1 flex w-0 min-w-full items-center">
        {children}
      </Box>
    </Box>
  )
}
