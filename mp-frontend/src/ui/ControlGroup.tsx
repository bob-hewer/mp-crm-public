import { Children, createContext, useContext, type ReactNode } from 'react'
import { controlProps, minimumHeight, type ControlAppearance } from './control-appearance'

type Segment = {
  tone: ControlAppearance['tone']
  disabled: boolean
  hideDividers: boolean
  autoWidth: boolean
  segmentBorders: boolean
}

export const GroupSegment = createContext<Segment | null>(null)

export function useControlDisabled(disabled = false) {
  return useContext(GroupSegment)?.disabled || disabled
}

type GroupProps = {
  appearance: ControlAppearance
  label?: string
  children: ReactNode
  disabled?: boolean
} & (
  | { orientation?: 'horizontal'; growIndex?: number; segmentBorders?: boolean }
  | { orientation: 'vertical'; growIndex?: never; segmentBorders?: never }
)

// Only the controls paint their hover fill.
const groupFrame = `h-auto! items-stretch! gap-0! overflow-clip bg-transparent! px-0!
  data-disabled:[&_.control-frame]:opacity-100`
const sharedFrame = '[&_.control-frame]:rounded-none! [&_.control-frame]:border-0!'
// Mixed variants can keep their individual strokes instead. Overlap adjacent
// one-pixel strokes so the following segment supplies the shared edge.
const joined = `not-first:-ms-px not-first:[&>.control-frame]:rounded-s-none!
  not-last:[&>.control-frame]:rounded-e-none!`

// Vertical rows share one pixel with the divider to keep the sum of their control heights.
const verticalSegment = 'flex min-w-0 flex-col not-first:-mt-px not-first:border-t'
const horizontalSegment = `flex items-stretch [&>*]:h-auto!
  [&_.control-frame]:h-auto! [&_.control-frame]:min-h-0! [&_.control-frame]:resize-none
  [&_textarea.control-frame]:field-sizing-content [&_textarea.control-frame]:py-0!`

export function ControlGroup({
  appearance, label, children, orientation = 'horizontal', growIndex, segmentBorders, disabled: disabledProp,
}: GroupProps) {
  const parent = useContext(GroupSegment)
  const frame = controlProps(appearance)
  const vertical = orientation === 'vertical'
  const disabled = useControlDisabled(disabledProp)
  const hideDividers = parent?.hideDividers || appearance.variant === 'ghost'
  const tone = appearance.tone ?? parent?.tone ?? 'content'
  const divider = hideDividers ? 'border-transparent' : vertical ? 'border-divider' : 'border-control-border'
  const separate = !!segmentBorders && !parent
  const edge = separate ? joined : vertical ? divider : `not-first:border-s ${divider}`
  const width = vertical || growIndex !== undefined ? 'w-full min-w-0' : ''
  return (
    <div role={label ? 'group' : undefined} aria-label={label} aria-disabled={disabled || undefined}
      data-disabled={disabled ? '' : undefined} style={frame.style}
      className={`${frame.className} ${minimumHeight[appearance.size]} ${width} ${groupFrame} ${separate ? 'border-0!' : sharedFrame} ${vertical ? 'flex-col' : ''}`}>
      {Children.map(children, (child, index) => {
        if (!child) return null
        const autoWidth = !vertical && index !== growIndex
        const layout = vertical ? verticalSegment
          : `${horizontalSegment} ${autoWidth ? 'shrink-0' : 'min-w-0 flex-1'}`
        return (
          <div className={`${layout} ${edge}`}>
            <GroupSegment.Provider value={{ tone, disabled, hideDividers, autoWidth, segmentBorders: separate }}>
              {child}
            </GroupSegment.Provider>
          </div>
        )
      })}
    </div>
  )
}
