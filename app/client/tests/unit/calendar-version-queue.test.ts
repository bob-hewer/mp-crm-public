import { expect, it } from 'vitest';
import { calendarVersionWriteQueue } from '@core/presentation/calendar/calendar-write-queue';

it('uses the acknowledged version between drops even before the feed refreshes', async () => {
  const enqueue = calendarVersionWriteQueue();
  const versions: number[] = [];
  const write = async (version: number) => {
    versions.push(version);
    return version + 1;
  };
  await enqueue('Task:1', 4, write);
  await Promise.all([enqueue('Task:1', 4, write), enqueue('Task:1', 4, write)]);
  await enqueue('Task:1', 10, write);
  await enqueue('Task:2', 1, write);
  expect(versions).toEqual([4, 5, 6, 10, 1]);
});
