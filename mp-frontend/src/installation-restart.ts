import { createContext, type RefObject } from 'react'

// Scoped to the current tab and mounted settings editor. Only an apply that
// can stop the HTTP listener should extend a pending session check.
export const InstallationRestart = createContext<RefObject<boolean> | null>(null)

// Revocation can remove the editor before its successful apply response.
// Keep only the acknowledgement in the current tab, outside the workspace.
export const SystemRestored = createContext<(() => void) | null>(null)
