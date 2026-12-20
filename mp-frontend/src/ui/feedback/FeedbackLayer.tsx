import { createContext, useContext, useState, type ReactNode } from 'react'
import { feedbackLabels } from './messages'

export const FeedbackContext = createContext<{ host: HTMLDivElement | null; close: string } | undefined>(undefined)

// Keep alerts inside the active theme and dialog focus boundary. The stack
// has no footprint in the grid, even when several requests fail at once.
export function FeedbackLayer({ children, locale }: { children: ReactNode; locale?: string }) {
  const outer = useContext(FeedbackContext)
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const close = outer?.close ?? feedbackLabels(locale === 'ru' ? 'ru' : 'en')('dismissMessage')
  return <FeedbackContext.Provider value={{ host, close }}>
    {children}
    <div ref={setHost} data-feedback-layer=""
      className="pointer-events-none fixed inset-x-0 top-3 z-50 mx-auto flex max-h-[85dvh] w-fit max-w-[calc(100%-1.5rem)] flex-col items-center gap-2 overflow-auto p-1 empty:hidden [&>*]:pointer-events-auto" />
  </FeedbackContext.Provider>
}

// Save feedback belongs to the workspace. Its center follows the content
// when the sidebar opens, independent of the global and dialog layers.
export const SaveFeedbackContext = createContext<HTMLDivElement | null | undefined>(undefined)

export function SaveFeedbackLayer({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  return <SaveFeedbackContext.Provider value={host}>
    {children}
    <div ref={setHost} className="pointer-events-none absolute inset-x-0 top-3 z-50 mx-auto flex max-h-[85dvh] w-fit max-w-[calc(100%-1.5rem)] flex-col gap-2 overflow-auto p-1 empty:hidden [&>*]:pointer-events-auto" />
  </SaveFeedbackContext.Provider>
}
