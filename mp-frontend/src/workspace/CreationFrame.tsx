import { createContext, useContext, useLayoutEffect, useState, type ComponentProps, type ReactNode } from 'react'
import { RecordCard } from '../ui/card/CardFrame'

// Changing the object replaces only the form. The frame keeps its size and
// header while each keyed form owns its own queries, input and commands.
type CreationControls = { header: ReactNode; close: () => void }
const CreationSlot = createContext<((controls: CreationControls) => void) | undefined>(undefined)

export function CreationFrame({ children, ...props }: Omit<ComponentProps<typeof RecordCard>, 'close'>) {
  const [controls, show] = useState<CreationControls>()
  return <RecordCard {...props} close={() => controls?.close()}>
    {controls?.header}
    <CreationSlot.Provider value={show}>{children}</CreationSlot.Provider>
  </RecordCard>
}

export function CreationHeader({ header, close }: CreationControls) {
  const show = useContext(CreationSlot)
  useLayoutEffect(() => show?.({ header, close }), [show, header, close])
  return null
}
