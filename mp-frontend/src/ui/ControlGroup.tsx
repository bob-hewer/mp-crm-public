import { Children, createContext, useContext, useRef, type ReactNode, type RefObject } from 'react'
import { useCardField } from './field-edit'
import { useFieldPresentation } from './field-presentation'
import { colorTransition } from './button-preview'
import { controlProps, minimumHeight, type ControlAppearance } from './control-appearance'

type Segment = {
  anchor: RefObject<HTMLDivElement | null>
  sharePopupAnchor: boolean
  tone: ControlAppearance['tone']
  hideDividers: boolean
  segmentBorders: boolean
  autoWidth: boolean
  size?: ControlAppearance['size']
  detached?: boolean
}

export const GroupSegment = createContext<Segment | null>(null)

// Slots inherit disabled state without becoming layout segments.
export const ControlDisabledContext = createContext(false)

export function useControlDisabled(disabled = false) {
  return useContext(ControlDisabledContext) || disabled
}

type GroupProps = {
  appearance: ControlAppearance
  className?: string
  label?: string
  sharePopupAnchor?: boolean
  segmentBorders?: boolean
  children: ReactNode
  disabled?: boolean
} & (
  | { orientation?: 'horizontal'; growIndex?: number; segmentClasses?: readonly string[] }
  | { orientation: 'vertical'; growIndex?: never; segmentClasses?: never }
)

// Only the controls paint their hover fill.
const groupFrame = `h-auto! items-stretch! align-middle gap-0! overflow-clip bg-transparent! px-0!
  data-disabled:[&_.control-frame]:opacity-100`
const sharedFrame = '[&_.control-frame]:rounded-none! [&_.control-frame]:border-0! [&_.control-frame]:inset-ring-0!'
// Draw above the child fills. Nested groups contribute only their dividers.
const sharedStroke = `relative inset-ring-0! after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit]
  after:inset-ring-(length:--border-width-action) after:inset-ring-action-normal-stroke/(--opacity-action-normal-stroke)
  motion-safe:after:transition-shadow motion-safe:after:duration-150 motion-safe:after:ease-out`
// Each slot marks the edges that meet a neighbour. The markers propagate
// through nested groups to the leaf controls that paint their own strokes.
const joined = `not-first:border-s border-transparent not-first:[--join-start:-1px] not-last:[--join-end:0px]
  not-first:[&_.control-frame]:rounded-s-none! not-last:[&_.control-frame]:rounded-e-none!`
const joinedRows = `border-transparent not-first:[--join-top:-1px] not-last:[--join-bottom:0px]
  not-first:[&_.control-frame]:rounded-t-none! not-last:[&_.control-frame]:rounded-b-none!`

// Vertical rows share one pixel with the divider to keep the sum of their control heights.
const verticalSegment = 'flex min-w-0 flex-col not-first:-mt-px not-first:border-t'
// Stretch only this segment's control, including a Field.Root wrapper.
// A nested vertical group still owns the height of each of its rows.
const horizontalSegment = `flex items-stretch [&>*]:h-auto! [&>.control-frame]:min-h-0!
  [&>:not(.control-frame)>.control-frame]:h-auto! [&_.control-frame]:resize-none
  [&_textarea.control-frame]:field-sizing-content [&_textarea.control-frame]:py-0!`

// Prefixes (scheme, country and currency) always use ControlGroup. Field
// actions and collection rows share its sizing, focus scope and popup anchor,
// but only administrative editors join their edges.
export function FieldGroup(props: GroupProps) {
  return <ControlGroup {...props} detached={useCardField()} />
}

export function ControlGroup({
  appearance, className = '', label, children, orientation = 'horizontal', growIndex, segmentBorders, segmentClasses, sharePopupAnchor, disabled: disabledProp, detached,
}: GroupProps & { detached?: boolean }) {
  const container = useContext(GroupSegment)
  // A joined prefix inside a detached row owns its own stroke.
  const parent = container?.detached ? null : container
  const frameRef = useRef<HTMLDivElement>(null)
  // A segment spanning several rows belongs to their popup width as well.
  const anchor = container?.sharePopupAnchor ? container.anchor : frameRef
  const shared = !!sharePopupAnchor || !!container?.sharePopupAnchor
  const frame = controlProps(appearance)
  const vertical = orientation === 'vertical'
  const disabled = useControlDisabled(disabledProp)
  const hideDividers = detached || parent?.hideDividers || appearance.variant === 'ghost' || appearance.variant === 'none'
  const tone = appearance.tone ?? container?.tone ?? 'content'
  const divider = hideDividers ? 'border-transparent' : 'border-control-border'
  const presentation = useFieldPresentation()
  const separate = !detached && (parent?.segmentBorders ?? segmentBorders ?? presentation.segmentBorders ?? false)
  const outline = separate
    ? `border-transparent! inset-ring-0! ${parent ? 'overflow-visible!' : 'segment-borders'}` : sharedFrame
  const stroke = !parent && !separate && appearance.border.line === 'solid' ? sharedStroke : ''
  const edge = detached ? '' : separate ? (vertical ? joinedRows : joined) : vertical ? divider : `not-first:border-s ${divider}`
  const width = vertical || growIndex !== undefined ? 'w-full min-w-0' : ''
  return (
    <div ref={frameRef} data-control-group={detached ? undefined : ''} data-field-parts={detached ? orientation : undefined}
      role={label ? 'group' : undefined} aria-label={label} aria-disabled={disabled || undefined}
      data-disabled={disabled ? '' : undefined} style={detached ? undefined : frame.style}
      className={detached ? `flex gap-1 ${width} ${vertical ? 'flex-col' : 'items-center'} ${className}`
        : `${frame.className} ${minimumHeight[appearance.size]} ${width} ${groupFrame} ${stroke} ${outline} ${vertical ? 'flex-col' : ''} ${className}`}>
      <ControlDisabledContext.Provider value={disabled}>
        {Children.map(children, (child, index) => {
          if (!child) return null
          const autoWidth = !vertical && index !== growIndex
          const layout = vertical ? (detached ? 'min-w-0' : verticalSegment)
            : `${detached ? 'flex items-center' : horizontalSegment} ${autoWidth ? 'shrink-0' : 'min-w-0 flex-1'}`
          return (
            <div data-segment={!vertical && !detached ? '' : undefined} className={`${layout} ${edge} ${colorTransition} ${segmentClasses?.[index] ?? ''}`}>
              <GroupSegment.Provider value={{ anchor, sharePopupAnchor: shared, tone, hideDividers, autoWidth,
                size: vertical || detached ? undefined : appearance.size, segmentBorders: separate, detached }}>
                {child}
              </GroupSegment.Provider>
            </div>
          )
        })}
      </ControlDisabledContext.Provider>
    </div>
  )
}
