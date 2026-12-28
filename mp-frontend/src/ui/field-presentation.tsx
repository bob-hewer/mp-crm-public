import { createContext, useContext, useLayoutEffect, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'

export type FieldLayout = 'tile' | 'linear'
export type FieldUsage = 'card' | 'admin'

export type FieldCopyLabels = {
  copy: string
  copied: string
  failed: string
}

type Settings = {
  locale?: string
  layout?: FieldLayout
  usage?: FieldUsage
  stretch?: boolean
  segmentBorders?: boolean
  describe?: (fieldType: string) => string | undefined
  copy?: FieldCopyLabels
  placeAction?: (kind: 'help' | 'input', size: string, button: ReactElement) => ReactElement
}

type PanelGroup = { count: number; update: (change: (count: number) => number) => void }
export const FieldPanels = createContext<PanelGroup | null>(null)

const Presentation = createContext<Settings>({})

// Both a single field and a whole form can choose a layout and editing policy.
export function FieldSet({ children, ...settings }: Settings & { children: ReactNode }) {
  const parent = useContext(Presentation)
  // Nested layout overrides still belong to the same form.
  const group = useContext(FieldPanels)
  const [count, update] = useState(0)
  return <FieldPanels.Provider value={group ?? { count, update }}>
    <Presentation.Provider value={{ ...parent, ...settings }}>{children}</Presentation.Provider>
  </FieldPanels.Provider>
}

// The layout editor can supply a single saved width (in pixels) for the group.
// Display mode has no resize affordance. A narrow group leaves room for the control.
export function FieldLayoutGroup({ labelWidth, children }: { labelWidth?: number; children: ReactNode }) {
  const { linear } = useFieldPresentation()
  const style = linear && labelWidth !== undefined ? { '--spacing-field-label': labelWidth + 'px' } as CSSProperties : undefined
  return (
    <div data-field-group="" style={style} className={linear ? 'flex min-w-0 flex-col gap-y-1.25' : 'flex min-w-0 flex-wrap items-start'}>
      {children}
    </div>
  )
}

export function useFieldPresentation() {
  const options = useContext(Presentation)
  return { ...options, linear: options.layout === 'linear', admin: options.usage === 'admin' }
}

// Sizing needs only the presence of a value. A renderer may also provide
// text to copy at the field edge or place copy actions inside its own inputs.
export type FieldSummary = { filled: boolean; copyText?: string }
export const FieldContent = createContext<{
  publish: (summary: FieldSummary) => void
  reserveCopy?: boolean
  copy?: FieldCopyLabels
} | null>(null)

export function useFieldContent({ filled, copyText }: FieldSummary) {
  const { publish, copy } = useContext(FieldContent) ?? {}
  useLayoutEffect(() => {
    publish?.({ filled, copyText })
  }, [publish, filled, copyText])
  return copy
}
