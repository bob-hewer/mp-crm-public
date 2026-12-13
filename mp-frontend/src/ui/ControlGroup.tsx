import { Children, createContext, useContext, type ReactNode } from 'react'
import { colorTransition } from './button-preview'
import { controlProps, minimumHeight, type ControlAppearance } from './control-appearance'

type Segment = {
  tone: ControlAppearance['tone']
  hideDividers: boolean
  autoWidth: boolean
}

export const GroupSegment = createContext<Segment | null>(null)

// Slots inherit disabled state without becoming layout segments.
export const ControlDisabledContext = createContext(false)

export function useControlDisabled(disabled = false) {
  return useContext(ControlDisabledContext) || disabled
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
const groupFrame = `h-auto! items-stretch! align-middle gap-0! overflow-clip bg-transparent! px-0!
  data-disabled:[&_.control-frame]:opacity-100`
const sharedFrame = '[&_.control-frame]:rounded-none! [&_.control-frame]:border-0! [&_.control-frame]:inset-ring-0!'
// Draw above the child fills. Nested groups contribute only their dividers.
const sharedStroke = `relative inset-ring-0! after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit]
  after:inset-ring-(length:--border-width-action) after:inset-ring-action-normal-stroke/(--opacity-action-normal-stroke)
  motion-safe:after:transition-shadow motion-safe:after:duration-150 motion-safe:after:ease-out`
// Clip the trailing stroke so only the next segment paints a translucent join.
const joined = `not-last:overflow-clip not-last:[&>*]:-me-(--border-width-action) not-last:[&>*]:grow
  not-first:[&_.control-frame]:rounded-s-none! not-last:[&_.control-frame]:rounded-e-none!`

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
  const divider = hideDividers ? 'border-transparent' : 'border-control-border'
  const separate = !!segmentBorders && !parent
  const stroke = !parent && !separate && appearance.border.line === 'solid' ? sharedStroke : ''
  const edge = separate ? joined : vertical ? divider : `not-first:border-s ${divider}`
  const width = vertical || growIndex !== undefined ? 'w-full min-w-0' : ''
  return (
    <div role={label ? 'group' : undefined} aria-label={label} aria-disabled={disabled || undefined}
      data-disabled={disabled ? '' : undefined} style={frame.style}
      className={`${frame.className} ${minimumHeight[appearance.size]} ${width} ${groupFrame} ${stroke} ${separate ? 'border-0! inset-ring-0!' : sharedFrame} ${vertical ? 'flex-col' : ''}`}>
      <ControlDisabledContext.Provider value={disabled}>
        {Children.map(children, (child, index) => {
          if (!child) return null
          const autoWidth = !vertical && index !== growIndex
          const layout = vertical ? verticalSegment
            : `${horizontalSegment} ${autoWidth ? 'shrink-0' : 'min-w-0 flex-1'}`
          return (
            <div className={`${layout} ${edge} ${colorTransition}`}>
              <GroupSegment.Provider value={{ tone, hideDividers, autoWidth }}>
                {child}
              </GroupSegment.Provider>
            </div>
          )
        })}
      </ControlDisabledContext.Provider>
    </div>
  )
}
