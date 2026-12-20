import { expect, it } from 'vitest'
import { dailyLoad, hourRange, minuteText, resourceWeek } from './resource-hours'

it('allows several windows per day and interprets an end of midnight as the exclusive day boundary', () => {
  expect(hourRange('09:00', '12:30')).toEqual({ startMinute: 540, endMinute: 750 })
  expect(hourRange('18:00', '00:00')).toEqual({ startMinute: 1080, endMinute: 1440 })
  expect(hourRange('00:00', '00:00')).toEqual({ startMinute: 0, endMinute: 1440 })
  expect(minuteText(1440)).toEqual('00:00')
  expect(hourRange('18:00', '02:00')).toBeUndefined()
  expect(hourRange('12:00', '12:00')).toBeUndefined()
  expect(hourRange('08:', '12:00')).toBeUndefined()
})

it('counts occupied unit hours across a DST Sunday in the resource zone and clips to each local day', () => {
  const days = resourceWeek('America/New_York', 0, new Date('2026-03-08T11:00:00Z'))
  expect(days).toHaveLength(8)
  expect(+days[7] - +days[6]).toEqual(23 * 3600000)
  const row = { id: 'one', version: 1, values: { start: '2026-03-08T04:30:00Z', end: '2026-03-09T05:30:00Z', quantity: 2 } }
  const result = dailyLoad(days, [row], 4)
  expect(result[5].hours).toEqual(1)
  expect(result[6]).toMatchObject({ hours: 46, fraction: 0.5 })
  expect(dailyLoad(days, [row], undefined)[6].fraction).toBeUndefined()
  expect(resourceWeek('America/New_York', 1, new Date('2026-03-08T11:00:00Z'))[0]).toEqual(days[7])
  const sunday = resourceWeek('America/New_York', 0, new Date('2026-03-08T11:00:00Z'), 'sunday')
  expect(sunday[0]).toEqual(days[6])
  expect(sunday[1]).toEqual(days[7])
})
