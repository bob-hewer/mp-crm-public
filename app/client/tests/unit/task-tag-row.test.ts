// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import RecordTagRow from '@core/records/views/RecordTagRow.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import type { RelationDescriptor } from '@core/metadata/contracts';
import { recordsPort, relationsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

const calls = vi.hoisted(() => ({
  create: vi.fn(),
  candidates: vi.fn(),
  updateQueued: vi.fn(),
}));
vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({ updateQueued: calls.updateQueued }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({
    data: ref({ ...object([field()]), actions: { create: true, read: true } }),
    error: ref(null),
  }),
}));

const relation: RelationDescriptor = {
  sourceObject: 'Task',
  key: 'tags',
  field: 'tags',
  kind: 'many_to_many',
  direction: 'forward',
  cardinality: 'many',
  relatedObjects: ['Tag'],
  sharedTags: true,
};
const task: RecordEnvelope = {
  id: 'task-row',
  version: 1,
  objectKey: 'Task',
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
  values: {},
};
function tag(id: string, name: string): RecordEnvelope {
  return { ...task, id, objectKey: 'Tag', values: { name, color: '#778899' } };
}
const existing = tag('tag-a', 'Архив');
let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  vi.clearAllMocks();
});
async function setup(
  items: RecordEnvelope[],
  linked: RecordEnvelope[] = [],
  objectKey = 'Task',
  draft = false,
) {
  calls.candidates.mockResolvedValue({ items, total: items.length });
  calls.updateQueued.mockResolvedValue({ ...task, version: 2 });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const metadata = {
    ...object([field('tags', 'relation_many')]),
    key: objectKey,
    actions: { create: true, update: true, relate: true },
  };
  const row = mount(RecordTagRow, {
    attachTo: document.body,
    props: {
      record: draft ? undefined : { ...task, objectKey },
      draftTags: draft ? linked : undefined,
      metadata,
      relation: { ...relation, sourceObject: objectKey },
      disabled: false,
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: { create: calls.create },
        [relationsPort as symbol]: {
          candidates: calls.candidates,
          draftCandidates: calls.candidates,
          query: vi.fn(async () => ({ items: linked, total: linked.length })),
        },
      },
      stubs: {
        UIcon: true,
      },
    },
  });
  cleanup = () => {
    row.unmount();
    cache.clear();
  };
  const plus = row.get<HTMLButtonElement>('[aria-label="taskAddTag"]').element;
  plus.focus();
  plus.click();
  // Replacing the focused trigger can emit focusout before the input gets focus.
  plus.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  await flushPromises();
  return row;
}

it.each(['Task', 'Payment'])(
  'selects an existing pill on %s without creating a new tag',
  async (objectKey) => {
    const row = await setup([existing], [], objectKey);
    const input = row.get<HTMLInputElement>('input');
    expect(document.activeElement).toBe(input.element);
    const choice = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (item) => item.textContent?.trim() === 'Архив',
    );
    expect(choice).toBeDefined();
    choice!.click();
    await flushPromises();
    expect(calls.create).not.toHaveBeenCalled();
    expect(calls.updateQueued.mock.calls[0]?.[1]).toEqual({ tags: { add: ['tag-a'], remove: [] } });
  },
);

it('restores the plus pill when the empty input loses focus', async () => {
  const row = await setup([existing]);
  const input = row.get('input');
  await input.trigger('focusout');
  expect(row.find('input').exists()).toBe(false);
  expect(row.find('[aria-label="taskAddTag"]').exists()).toBe(true);
});

it('uses the plus pill height and rim without the outer focus halo', async () => {
  const row = await setup([existing]);
  const input = row.get('input');
  expect(input.classes()).toEqual(
    expect.arrayContaining([
      'ring',
      'ring-inset',
      'h-5',
      'ring-primary/50',
      'focus-visible:outline-0',
      'focus-visible:ring-primary/50',
    ]),
  );
  expect(input.classes()).not.toContain('focus-visible:outline-3');
});

it('unlinks a selected tag using the button inside its pill', async () => {
  const row = await setup([existing], [existing]);
  await row.get('.option-pill button[aria-label="taskRemoveTag Архив"]').trigger('click');
  await vi.waitFor(() => expect(calls.updateQueued).toHaveBeenCalledOnce());
  expect(calls.updateQueued.mock.calls[0]?.[1]).toEqual({ tags: { add: [], remove: ['tag-a'] } });
});

it('creates and attaches the typed tag directly on Enter', async () => {
  calls.create.mockResolvedValue(tag('tag-b', 'Запись'));
  const row = await setup([]);
  const input = row.get<HTMLInputElement>('input');
  await input.setValue('  Запись  ');
  expect(input.element.value).toBe('  Запись  ');
  expect(document.querySelector('[role="option"]')).toBeNull();
  await input.trigger('keydown', { key: 'Enter' });
  await vi.waitFor(() => expect(calls.updateQueued).toHaveBeenCalledOnce());
  expect(calls.create).toHaveBeenCalledWith(
    'Tag',
    expect.any(String),
    { name: 'Запись' },
    expect.any(String),
  );
  expect(calls.updateQueued.mock.calls[0]?.[1]).toEqual({ tags: { add: ['tag-b'], remove: [] } });
});

it('adds a tag to a quick-entry draft before a task id exists', async () => {
  const row = await setup([existing], [], 'Task', true);
  const choice = document.querySelector<HTMLElement>('[role="option"]');
  expect(choice).toBeTruthy();
  choice!.click();
  await flushPromises();
  expect(row.emitted('update:draftTags')?.[0]).toEqual([[existing]]);
  expect(calls.updateQueued).not.toHaveBeenCalled();
});
