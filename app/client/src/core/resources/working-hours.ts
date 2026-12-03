export interface WorkingRange {
  start: string;
  end: string;
}

export function readWeek(values: unknown): WorkingRange[][] {
  const week = Array.from({ length: 7 }, (): WorkingRange[] => []);
  for (const item of Array.isArray(values) ? values : []) {
    const match = /^([1-7]) (\d\d:\d\d)-(\d\d:\d\d)$/.exec(String(item));
    if (match)
      week[Number(match[1]) - 1]!.push({
        start: match[2]!,
        end: match[3] === '24:00' ? '00:00' : match[3]!,
      });
  }
  return week;
}
export function writeWeek(week: WorkingRange[][]): string[] {
  return week.flatMap((ranges, day) =>
    ranges.map((r) => `${day + 1} ${r.start}-${r.end === '00:00' ? '24:00' : r.end}`),
  );
}
export function identicalDays(week: WorkingRange[][]) {
  return week.every((ranges) => JSON.stringify(ranges) === JSON.stringify(week[0]));
}
