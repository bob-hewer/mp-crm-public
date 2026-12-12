import { Children, createContext, type ReactNode } from 'react'
import { controlProps, type ControlAppearance } from './control-appearance'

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
      className={`${frame.className} gap-0! overflow-clip bg-transparent! px-0!`}>
      <GroupTone.Provider value={appearance.tone ?? 'content'}>
        {Children.map(children, child => child && (
          <div className="flex h-full shrink-0 items-center border-control-border not-first:border-s
            [&>*]:h-full! [&_.border-action]:h-full! [&_.border-action]:min-h-0! [&_.border-action]:resize-none
            [&_.border-action]:rounded-none! [&_.border-action]:border-0!">
            {child}
          </div>
        ))}
      </GroupTone.Provider>
    </div>
  )
}
