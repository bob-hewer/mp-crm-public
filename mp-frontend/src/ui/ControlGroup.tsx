import { Children, createContext, useContext, type ReactNode } from 'react'
import { controlProps, minimumHeight, type ControlAppearance } from './control-appearance'

export const GroupTone = createContext<ControlAppearance['tone']>(undefined)
const GroupDisabled = createContext(false)
const GhostRows = createContext(false)

// Only the outer frame rounds the corners, including when a row is itself a group.
const groupFrame = 'h-auto! items-stretch! gap-0! overflow-clip px-0! [&_.control-frame]:rounded-none!'

export function useControlDisabled(disabled = false) {
  return useContext(GroupDisabled) || disabled
}

// The outer frame owns height, corners and border. Keep each segment's own
// colors and keyboard handling, even when it renders extra form elements.
export function ControlGroup({ appearance, label, children, growIndex, disabled: disabledProp }: {
  appearance: ControlAppearance
  label: string
  children: ReactNode
  growIndex?: number
  disabled?: boolean
}) {
  const frame = controlProps(appearance)
  const disabled = useControlDisabled(disabledProp)
  const hideDivider = useContext(GhostRows) || appearance.variant === 'ghost'
  const divider = hideDivider ? 'border-transparent' : 'border-control-border'
  const width = growIndex === undefined ? '' : 'w-full min-w-0'
  return (
    <div role="group" aria-label={label} aria-disabled={disabled || undefined} data-disabled={disabled ? '' : undefined} style={frame.style}
      className={`${frame.className} ${minimumHeight[appearance.size]} ${width} ${groupFrame} bg-transparent!
        data-disabled:[&_.control-frame]:opacity-100`}>
      <GroupTone.Provider value={appearance.tone ?? 'content'}>
        <GroupDisabled.Provider value={disabled}>
          {Children.map(children, (child, index) => child && (
            <div className={`flex ${index === growIndex ? 'min-w-0 flex-1' : 'shrink-0'} items-stretch ${divider} not-first:border-s
              [&>*]:h-auto! [&_.control-frame]:h-auto! [&_.control-frame]:min-h-0! [&_.control-frame]:resize-none [&_textarea.control-frame]:field-sizing-content [&_textarea.control-frame]:py-0!
              [&_.control-frame]:border-0!`}>
              {child}
            </div>
          ))}
        </GroupDisabled.Provider>
      </GroupTone.Provider>
    </div>
  )
}

// The outer frame keeps its focus border while moving between rows or segments.
export function ControlRows({ appearance, children }: {
  appearance: ControlAppearance
  children: (inner: ControlAppearance) => ReactNode
}) {
  const frame = controlProps(appearance, 'input')
  const ghost = appearance.variant === 'ghost'
  const divider = ghost ? 'divide-transparent!' : 'divide-divider!'
  return (
    <div style={frame.style} className={`${frame.className} ${groupFrame} w-full flex-col divide-y! ${divider}`}>
      <GhostRows.Provider value={ghost}>
        {children({ ...appearance, variant: 'none', border: { ...appearance.border, width: 0 } })}
      </GhostRows.Provider>
    </div>
  )
}
