import { expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import type { IHttpClient, RequestOptions, ResponseDecoder } from '@core/http/i-http-client';
import { TaskSchedules } from '@core/records/task-schedules';

const input = { expectedVersion: 4, modelRevision: 'rev', values: { dueAt: null } };
const changes = [
  { id: 'child', label: 'Запись', before: {}, after: {}, version: 5, reason: 'parentBounds' },
];
const versions = { '49919b81-0cc2-4127-8cb8-7eb1f0b7b9ad': 4, child: 5 };
const preview = { changes, expectedVersions: versions, conflicts: [] };
function fixture(replies: unknown[]) {
  const sent: { path: string; body: unknown }[] = [];
  const http: IHttpClient = {
    async request<T>(path: string, decoder: ResponseDecoder<T>, options?: RequestOptions) {
      sent.push({ path, body: options?.body });
      return decoder.parse(replies.shift());
    },
  };
  const changed = vi.fn();
  return { schedules: new TaskSchedules(http, changed), sent, changed };
}
it('cancels a cascade without committing or invalidating records', async () => {
  const { schedules, sent, changed } = fixture([preview]);
  const saved = schedules.update('49919b81-0cc2-4127-8cb8-7eb1f0b7b9ad', input);
  await flushPromises();
  expect(schedules.prompt.value?.preview.changes[0]?.label).toBe('Запись');
  schedules.cancelAll();
  await expect(saved).rejects.toMatchObject({ name: 'AbortError' });
  expect(sent).toHaveLength(1);
  expect(changed).not.toHaveBeenCalled();
});
it('recalculates the selected interval and applies precisely the reviewed versions', async () => {
  const record = {
    objectKey: 'Task',
    id: '49919b81-0cc2-4127-8cb8-7eb1f0b7b9ad',
    version: 5,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
    createdBy: null,
    updatedBy: null,
    values: {},
  };
  const { schedules, sent, changed } = fixture([
    {
      ...preview,
      changes: [],
      conflicts: [
        {
          id: '49919b81-0cc2-4127-8cb8-7eb1f0b7b9ad',
          reason: 'deadlineInsideInterval',
          choices: [{ key: 'move', after: {} }],
        },
      ],
    },
    preview,
    { ...preview, record },
  ]);
  const saved = schedules.update('49919b81-0cc2-4127-8cb8-7eb1f0b7b9ad', input);
  await flushPromises();
  schedules.prompt.value?.resolve('move');
  await flushPromises();
  expect(schedules.prompt.value?.preview.changes).toHaveLength(1);
  schedules.prompt.value?.resolve('apply');
  expect(await saved).toMatchObject(record);
  expect(sent.map((item) => item.path.split('/').pop())).toEqual(['preview', 'preview', 'apply']);
  expect(sent[2]?.body).toMatchObject({ choice: 'move', expectedVersions: versions });
  expect(changed).toHaveBeenCalledWith(['child']);
});
it('requires separate confirmation for each successor reduced to a milestone', async () => {
  const ids = ['first', 'second'];
  const conflict = (id: string) => ({
    id,
    reason: 'milestoneRequired',
    choices: [{ key: 'milestone', after: {} }],
  });
  const { schedules, sent } = fixture([
    { ...preview, conflicts: ids.map(conflict) },
    { ...preview, conflicts: [conflict('second')] },
    preview,
  ]);
  const saved = schedules.update('parent', input);
  await flushPromises();
  schedules.prompt.value?.resolve('milestone');
  await flushPromises();
  expect(sent[1]?.body).toMatchObject({ confirmMilestones: ['first'] });
  schedules.prompt.value?.resolve('milestone');
  await flushPromises();
  expect(sent[2]?.body).toMatchObject({ confirmMilestones: ids });
  schedules.cancelAll();
  await expect(saved).rejects.toMatchObject({ name: 'AbortError' });
  expect(sent.every((call) => call.path.endsWith('/preview'))).toBe(true);
});

it('checks the field owner again before applying a schedule after preview', async () => {
  const id = '49919b81-0cc2-4127-8cb8-7eb1f0b7b9ad';
  const record = {
    objectKey: 'Task',
    id,
    version: 5,
    values: {},
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
    createdBy: null,
    updatedBy: null,
  };
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  const requests: string[] = [];
  const http: IHttpClient = {
    async request(path, decoder) {
      requests.push(path);
      if (path.endsWith('/preview')) {
        await wait;
        return decoder.parse({ ...preview, changes: [] });
      }
      return decoder.parse({ ...preview, changes: [], record });
    },
  };
  let complete = true;
  const schedules = new TaskSchedules(http, vi.fn());
  const saving = schedules.update(id, input, () => complete);
  expect(requests.map((path) => path.split('/').pop())).toEqual(['preview']);
  complete = false;
  release();
  await expect(saving).rejects.toMatchObject({ name: 'AbortError' });
  expect(requests.map((path) => path.split('/').pop())).toEqual(['preview']);
});
