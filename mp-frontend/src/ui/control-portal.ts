import { createContext, type RefObject } from 'react'

// Keep popups inside the theme scope but outside clipped groups and scroll areas.
export const ControlPortalContext = createContext<RefObject<HTMLDivElement | null> | undefined>(undefined)
