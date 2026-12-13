import { createContext, type RefObject } from 'react'

// Menus, hints and popovers share the surface and contrast of the current theme.
export const popupSurface = 'bg-surface text-content ring ring-popup-border shadow-md'

// Keep popups inside the theme scope but outside clipped groups and scroll areas.
export const ControlPortalContext = createContext<RefObject<HTMLDivElement | null> | undefined>(undefined)
