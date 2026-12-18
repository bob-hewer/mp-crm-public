import { createContext, useContext, useLayoutEffect, useState } from 'react'
import { panelInset, type CardLayout } from './card-layout'

export type CardColumns = 1 | 2 | 3
export type CardDefault = { expanded: boolean; change?: (expanded: boolean) => void }
export const CardColumnsContext = createContext<CardColumns>(1)
export const CardSizingContext = createContext<{
  setLimit: (limit: CardColumns) => void
  toggle?: () => void
  defaultSize?: CardDefault
} | null>(null)

// Only the body knows which of the three regions this record can show.
export function useCardColumns(maximum: CardColumns = 3) {
  const setLimit = useContext(CardSizingContext)?.setLimit
  useLayoutEffect(() => {
    if (!setLimit) return
    setLimit(maximum)
    return () => setLimit(3)
  }, [setLimit, maximum])
  return Math.min(useContext(CardColumnsContext), maximum) as CardColumns
}

// Keep the requested size separate from the space the host currently offers.
// A sidebar change may temporarily take away a column without losing the choice.
export function useCardSize(initiallyExpanded = false, remembered?: () => 2 | 3 | undefined, remember?: (columns: 2 | 3) => void) {
  const [expanded, setExpanded] = useState(initiallyExpanded)
  const [last, setLast] = useState(remembered)
  function select(columns: CardColumns) {
    setExpanded(columns > 1)
    if (columns !== 1 && columns !== last) {
      setLast(columns)
      remember?.(columns)
    }
  }
  return { expanded, last, select }
}

type Measurements = Pick<CardLayout, 'width' | 'gap'>

export function cardPanelWidth({ width, gap }: Measurements, columns: CardColumns) {
  return panelInset + width * columns + gap * (columns - 1)
}

export function fittingColumns(layout: Measurements, available: number, limit: CardColumns): CardColumns {
  if (limit === 3 && available >= cardPanelWidth(layout, 3)) return 3
  if (limit >= 2 && available >= cardPanelWidth(layout, 2)) return 2
  return 1
}

// Adjacent arrangements differ by one column and one gap. Shifting the
// thresholds by half that step gives the nearest available arrangement.
export function nearestColumns(layout: Measurements, width: number, limit: CardColumns) {
  return fittingColumns(layout, width + (layout.width + layout.gap) / 2, limit)
}
