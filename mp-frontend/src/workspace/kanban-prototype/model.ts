// Throwaway Storybook data. No record IDs, writes or settings from a CRM session.
import type { Stage, Transition } from '../pipeline-editor'
import { createI18n } from '../../i18n'

export const i18n = createI18n(['ru'])
export const t = (message: string) => i18n._({ id: message, message })
export type Variant = 'A' | 'B' | 'C'
export type Kind = 'pipeline' | 'board' | 'tasks'
export type Rules = {
  conditions?: Stage['entry']
  required?: string[]
  before?: string[]
  after?: string[]
}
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
  entry?: Rules
  exit?: Rules
  blocked?: string[]
  paused?: Transition[]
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
  base?: object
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

// Storybook links can preview the seven switches without changing the CRM environment.
const switches = new URLSearchParams(location.search)
export const dark = switches.get('theme') === 'dark'
function enabled(key: string, fallback: boolean) {
  const value = switches.get('MP_KANBAN_' + key)
  return value === 'true' || value !== 'false' && fallback
}
function features(direction: 'IN' | 'OUT') {
  const initial = direction === 'IN'
  return {
    conditions: enabled(direction + '_COND', initial),
    required: enabled(direction + '_REQUIRED', initial),
    automation: enabled(direction + '_AUTO', initial),
  }
}
export const rules = { entry: features('IN'), exit: features('OUT'), transitions: enabled('TRANS', false) }
export function allowed(board: Board, source: Lane, target: Lane) {
  if (board.kind === 'pipeline') return board.transitions.some(edge => edge.from === source.id && edge.to === target.id)
  return !rules.transitions || !source.blocked?.includes(target.id)
}
