// Throwaway Storybook data. No record IDs, writes or settings from a CRM session.
import type { Stage, Transition } from '../pipeline-editor'
import { createI18n } from '../../i18n'

export const i18n = createI18n(['ru'])
export const t = (message: string) => i18n._({ id: message, message })
export type Variant = 'A' | 'B' | 'C'
export type Kind = 'pipeline' | 'board' | 'tasks'
export type Lane = {
  id: string
  name: string
  color: string
  hidden?: boolean
  fixed?: boolean
  outcome?: 'open' | 'completed' | 'cancelled'
  limit?: string
  personal?: string
  stage?: Stage
}
export const isStart = (lane: Lane) => lane.stage ? lane.stage.kind === 'start' : lane.id === 'new'

export type Board = {
  kind: Kind
  group: 'status' | 'payment'
  alternate: Lane[]
  name: string
  fields: string[]
  lanes: Lane[]
  order: 'manual' | 'automatic'
  creation: string[]
  total: 'none' | 'duration' | 'amount'
  metric: 'sum' | 'average' | 'max' | 'min' | 'count'
  coloring: 'none' | 'option'
  colorField: 'stage' | 'priority'
  limit: string
  personal: string
  base: string[]
  shared: boolean
  transitions: Transition[]
}
export type Edit = (patch: Partial<Board>) => void
export type PickerProps = { fields: string[]; change: (fields: string[]) => void; inMenu?: boolean; kind: Kind }
export const move = <T,>(items: T[], from: number, to: number) => {
  const next = [...items]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}
