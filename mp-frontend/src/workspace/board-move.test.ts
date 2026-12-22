import { expect, it } from 'vitest'
import type { RecordRow } from '../records'
import { adjustMeasure, boardMove, projectMove } from './board-move'

const row = { id: 'a', version: 1, values: { fee: '90.1' } }
const other = { id: 'b', version: 1, values: { fee: '20.2' } }
function lane(id: string, records: RecordRow[], total: number, value: string) {
  return { id, label: id, heading: id, records, total, aggregate: {
    label: 'Fee',
    value,
    adjust: (record: RecordRow, delta: -1 | 1, count: number) => adjustMeasure('sum', value, record.values.fee, delta, count),
  } }
}

it('uses each full total once even if the grouped query finishes before the cards', () => {
  const pages = [lane('from', [row], 2, '120.1'), lane('to', [other], 3, '40.2')]
  const move = boardMove(pages, row, 'to', 1)
  const refreshed = [lane('from', [row], 2, '30.0'), lane('to', [other], 3, '130.3')]
  for (const columns of [pages, refreshed]) {
    const shown = projectMove(columns, move)
    expect(shown.map(column => [column.total, column.aggregate?.value])).toEqual([[1, '30.0'], [4, '130.3']])
    expect(shown[1].records).toEqual([other, row])
    expect(projectMove(shown, move)).toBe(shown)
  }
  expect(projectMove(pages)).toBe(pages)
  expect(pages[0].records).toEqual([row])
})

it('drops stale proposals on access or version changes and leaves totals alone on reorder', () => {
  const pages = [lane('from', [row, other], 2, '110.3')]
  const move = boardMove(pages, row, 'from', 1, 'board:1')
  const shown = projectMove(pages, move, undefined, 'board:1')
  expect(shown[0].records).toEqual([other, row])
  expect(shown[0].aggregate).toBe(pages[0].aggregate)
  expect(projectMove(pages, move, undefined, 'board:2')).toBe(pages)
  const latest = [lane('from', [{ ...row, version: 2 }], 1, '90.1')]
  expect(projectMove(latest, move, undefined, 'board:1')).toBe(latest)
})

it('preserves decimal precision and signed amounts without guessing unavailable reductions', () => {
  expect(adjustMeasure('sum', '9007199254740993.20', '0.35', 1, 3)).toBe('9007199254740993.55')
  expect(adjustMeasure('sum', '0.15', '1.2', -1, 2)).toBe('-1.05')
  expect(adjustMeasure('sum', null, '10', -1, 2)).toBeUndefined()
  expect(adjustMeasure('count', '0', 'date', -1, 2)).toBeUndefined()
  expect(adjustMeasure('count', '5', 0, -1, 4)).toBe('4')
  expect(adjustMeasure('sum', '0', '10', -1, 0)).toBe('0')
})
