import { Children, createContext, type ReactNode } from 'react'
import { controlProps, minimumHeight, type ControlAppearance } from './control-appearance'

export const GroupTone = createContext<ControlAppearance['tone']>(undefined)

// The outer frame owns height, corners and border. Keep each segment's own
// colors and keyboard handling, even when it renders extra form elements.
export function ControlGroup({ appearance, label, children }: {
  appearance: ControlAppearance
  label: string
  children: ReactNode
}) {
  const frame = controlProps(appearance)
  return (
    <div role="group" aria-label={label} style={frame.style}
      className={`${frame.className} ${minimumHeight[appearance.size]} h-auto! items-stretch! gap-0! overflow-clip bg-transparent! px-0!`}>
      <GroupTone.Provider value={appearance.tone ?? 'content'}>
        {Children.map(children, child => child && (
          <div className="flex shrink-0 items-stretch border-control-border not-first:border-s
            [&>*]:h-auto! [&_.border-action]:h-auto! [&_.border-action]:min-h-0! [&_.border-action]:resize-none [&_textarea.border-action]:field-sizing-content [&_textarea.border-action]:py-0!
            [&_.border-action]:rounded-none! [&_.border-action]:border-0!">
            {child}
          </div>
        ))}
      </GroupTone.Provider>
    </div>
  )
}
