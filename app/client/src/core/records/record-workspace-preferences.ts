export type RecordView = 'table' | 'kanban' | 'calendar';

export function readStringList(
  storage: Pick<Storage, 'getItem'>,
  key: string,
): string[] | undefined {
  try {
    const raw = storage.getItem(key);
    if (raw === null) return undefined;
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) && value.every((item) => typeof item === 'string')
      ? [...new Set(value)]
      : undefined;
  } catch {
    return undefined;
  }
}

export function readRecordView(
  storage: Pick<Storage, 'getItem'>,
  key: string,
): RecordView | undefined {
  try {
    const value = storage.getItem(key);
    return value === 'table' || value === 'kanban' || value === 'calendar' ? value : undefined;
  } catch {
    return undefined;
  }
}

export function writePreference(
  storage: Pick<Storage, 'setItem'>,
  key: string,
  value: string | readonly string[],
): void {
  try {
    storage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
  } catch {
    // URL state and metadata defaults remain usable when storage is unavailable.
  }
}

export function workspacePreferenceKey(
  kind: 'columns' | 'view',
  userId: string,
  objectKey: string,
): string {
  return `mp-crm:records:${kind}:${userId}:${objectKey}`;
}
