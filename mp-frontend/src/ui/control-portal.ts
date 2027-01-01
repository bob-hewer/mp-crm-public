import { createContext, type RefObject } from 'react'

export { popoverSurface as popupSurface } from '../components/ui/popover'

// Keep popups inside the theme scope but outside clipped groups and scroll areas.
export const ControlPortalContext = createContext<RefObject<HTMLDivElement | null> | undefined>(undefined)
