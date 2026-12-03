import { taskObjectKey, taskSections } from '@core/routing/routes';

const taskWorkspacePath = new RegExp(
  `^/tasks(?:/(?:${taskSections.join('|')}|(?:list|crm)/[^/]+))?/?$`,
);

export interface RecordPanelEntry {
  objectKey: string;
  recordId: string;
  full: boolean;
  modal?: boolean;
}
/** Resolve record links without moving the surrounding list/card workspace. */
export function recordPanelTarget(
  href: string,
  base: string,
): Pick<RecordPanelEntry, 'objectKey' | 'recordId'> | undefined {
  const url = new URL(href, base);
  if (url.origin !== new URL(base).origin) return;
  const record = url.pathname.match(/^\/records\/([^/]+)(?:\/([^/]+))?\/?$/);
  const user = url.pathname.match(/^\/users\/([^/]+)\/?$/);
  const task = taskWorkspacePath.test(url.pathname);
  const objectKey = task ? taskObjectKey : user ? 'User' : record?.[1];
  const recordId = user?.[1] ?? record?.[2] ?? url.searchParams.get('record');
  if (!objectKey || !recordId || recordId === 'new') return;
  return { objectKey: decodeURIComponent(objectKey), recordId: decodeURIComponent(recordId) };
}
export function pushRecordPanel(
  entries: readonly RecordPanelEntry[],
  target: Pick<RecordPanelEntry, 'objectKey' | 'recordId'> &
    Partial<Pick<RecordPanelEntry, 'full' | 'modal'>>,
): RecordPanelEntry[] {
  const existing = entries.findIndex(
    (item) => item.objectKey === target.objectKey && item.recordId === target.recordId,
  );
  return existing < 0
    ? [...entries, { ...target, full: target.full ?? false }]
    : entries.slice(0, existing + 1);
}
