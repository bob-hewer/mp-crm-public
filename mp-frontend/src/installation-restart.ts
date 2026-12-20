import { createContext, type RefObject } from 'react'

// Scoped to the current tab and mounted settings editor. Only an apply that
// can stop the HTTP listener should extend a pending session check.
export const InstallationRestart = createContext<RefObject<boolean> | null>(null)
