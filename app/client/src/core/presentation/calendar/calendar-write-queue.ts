/** Preserve each record's optimistic concurrency fence across gestures made before its write settles. */
export function calendarWriteQueue<T>() {
  const pending = new Map<string, { confirmed: T; tail: Promise<void> }>();
  return async (key: string, baseline: T, write: (confirmed: T) => Promise<T>) => {
    const entry = pending.get(key) ?? { confirmed: baseline, tail: Promise.resolve() };
    const operation = entry.tail.then(async () => {
      entry.confirmed = await write(entry.confirmed);
    });
    const settled = operation.then(
      () => undefined,
      () => undefined,
    );
    entry.tail = settled;
    pending.set(key, entry);
    try {
      await operation;
    } finally {
      if (entry.tail === settled) pending.delete(key);
    }
  };
}

/** A refreshed calendar feed may still display the version preceding our last successful drop. */
export function calendarVersionWriteQueue() {
  const enqueue = calendarWriteQueue<number>();
  const savedVersions = new Map<string, number>();
  return (key: string, baseline: number, write: (version: number) => Promise<number>) =>
    enqueue(key, baseline, async (queuedVersion) => {
      const version = Math.max(baseline, queuedVersion, savedVersions.get(key) ?? baseline);
      const saved = await write(version);
      savedVersions.set(key, saved);
      return saved;
    });
}
