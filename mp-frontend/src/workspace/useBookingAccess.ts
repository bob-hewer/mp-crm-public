import { useQuery } from '@tanstack/react-query'
import { catalogQuery, useSubject } from './runtime'
import type { CatalogItem } from './schema'

export function bookingAccess(items: CatalogItem[]) {
  return ['Booking', 'Occupancy', 'PlanningResource'].every(name =>
    items.some(item => item.object === name && item.actions.includes('read')))
}

// Observe the same catalog as the workspace without starting another request.
export function useBookingAccess() {
  const query = useQuery({ ...catalogQuery(useSubject(), 'en'), enabled: false,
    select: data => bookingAccess(data.items) })
  return query.isSuccess && query.data
}
