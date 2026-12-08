// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computed, defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { ApiError } from '@core/http/errors';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { recordSchema, trashPageSchema, type TrashRecord } from '@core/records/contracts';
import TrashPage from '@core/records/views/TrashPage.vue';
import { object } from './fixtures';

const notices = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const access = vi.hoisted(() => ({ crm: true, tasks: true }));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({
    administrativeAccess: (capability: 'crm' | 'tasks') => access[capability],
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notices }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    entity: (key: string) => key,
    locale: ref('en-GB'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: defineComponent({
    props: ['modelValue', 'items', 'placeholder'],
    emits: ['update:modelValue'],
    setup(props, { emit }) {
      return () =>
        h(
          'select',
          {
            value: props.modelValue,
            onChange: (event: Event) =>
              emit('update:modelValue', (event.target as HTMLSelectElement).value),
          },
          [
            h('option', { value: '', disabled: true }, props.placeholder),
            ...(props.items as { value: string; label: string }[]).map((item) =>
              h('option', { value: item.value }, item.label),
            ),
          ],
        );
    },
  }),
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: defineComponent({
    props: ['modelValue'],
    emits: ['update:modelValue'],
    setup(props, { emit }) {
      return () =>
        h('input', {
          value: props.modelValue,
          onInput: (event: Event) =>
            emit('update:modelValue', (event.target as HTMLInputElement).value),
        });
    },
  }),
}));
vi.mock('@core/ui/PaginationBar.vue', () => ({
  default: defineComponent({
    props: ['offset'],
    emits: ['change'],
    setup(props, { emit }) {
      const next = computed(() => Number(props.offset) + 50);
      return () => h('button', { onClick: () => emit('change', next.value) }, 'Next page');
    },
  }),
}));

const row: TrashRecord = {
  objectKey: 'WorkItem',
  id: '11111111-1111-4111-8111-111111111111',
  version: 7,
  modelRevision: 'model-revision',
  values: { name: 'Deleted draft' },
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-01-01T00:00:00+00:00',
  updatedAt: '2026-07-01T00:00:00+00:00',
  deletedAt: '2026-07-01T00:00:00+00:00',
  purgeAt: '2026-10-09T00:00:00+00:00',
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.clearAllMocks();
  access.crm = true;
  access.tasks = true;
});

async function fixture(
  restoreAllowed = true,
  includeTasks = false,
  chooseObject = true,
  administrator = false,
  canDelete = true,
) {
  const descriptor = object();
  descriptor.actions['restore'] = restoreAllowed;
  descriptor.actions['delete'] = canDelete;
  const catalogue = vi.fn(async () => ({
    objects: [
      descriptor,
      ...(includeTasks
        ? ['Task', 'TaskList', 'TaskListFolder', 'Tag'].map((key) => ({ ...object(), key }))
        : []),
      { ...object(), key: 'VirtualAccount', persistence: 'virtual' },
      { ...object(), key: 'Denied', actions: { read: false } },
    ],
    administrator,
    policyRevision: 1,
  }));
  let items = [row];
  const trash = vi.fn(async () => ({ items, total: items.length ? 51 : 0, policyRevision: 1 }));
  const restore = vi.fn(async () => {
    items = [];
    return { ...row, deletedAt: null, version: 8 };
  });
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const wrapper = mount(TrashPage, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: { catalogue },
        [recordsPort as symbol]: { trash, restore },
      },
      stubs: { PageHeader: true, LoadingState: true },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  if (chooseObject) {
    await wrapper.get('select').setValue('WorkItem');
    await flushPromises();
  }
  return { wrapper, cache, catalogue, trash, restore };
}

describe('record trash', () => {
  it.each([
    [false, true],
    [true, false],
    [true, true],
  ])(
    'requires both administrator (%s) and delete access (%s) for purge actions',
    async (administrator, canDelete) => {
      const { wrapper } = await fixture(true, false, true, administrator, canDelete);
      for (const action of ['trashPermanentlyDelete', 'trashEmptyAction']) {
        expect(wrapper.text().includes(action)).toBe(administrator && canDelete);
      }
    },
  );

  it('requires server deadlines for trash while keeping the ordinary record contract unchanged', () => {
    expect(
      trashPageSchema.parse({ items: [row], total: 1, policyRevision: 1 }).items[0]?.purgeAt,
    ).toBe(row.purgeAt);
    expect(
      trashPageSchema.safeParse({
        items: [{ ...row, deletedAt: null }],
        total: 1,
        policyRevision: 1,
      }).success,
    ).toBe(false);
    const { purgeAt: _deadline, ...ordinary } = row;
    expect(recordSchema.safeParse({ ...ordinary, deletedAt: null }).success).toBe(true);
    expect(
      trashPageSchema.safeParse({ items: [ordinary], total: 1, policyRevision: 1 }).success,
    ).toBe(false);
  });

  it('uses current capabilities and restores the exact version through the common record command', async () => {
    const { wrapper, restore, trash } = await fixture();
    expect(wrapper.findAll('option:not([disabled])').map((option) => option.text())).toEqual([
      'WorkItem',
    ]);
    expect(wrapper.text()).toContain('Deleted draft');
    expect(wrapper.get(`time[datetime="${row.purgeAt}"]`).text()).toContain('9 Oct 2026');
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'restore')!
      .trigger('click');
    await flushPromises();
    expect(restore).toHaveBeenCalledExactlyOnceWith('WorkItem', row.id, 7, 'model-revision');
    expect(trash).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).not.toContain('Deleted draft');
    expect(notices.success).toHaveBeenCalledWith('restored');
  });

  it('pages server results and resets pagination for an explicit search', async () => {
    const { wrapper, trash, cache } = await fixture(false);
    expect(wrapper.findAll('button').some((button) => button.text() === 'restore')).toBe(false);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Next page')!
      .trigger('click');
    await flushPromises();
    expect(trash).toHaveBeenLastCalledWith(
      'WorkItem',
      { limit: 50, offset: 50, search: '' },
      expect.any(AbortSignal),
    );
    await wrapper.get('.local-search button').trigger('click');
    await wrapper.get('input').setValue('  draft  ');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(trash).toHaveBeenLastCalledWith(
      'WorkItem',
      { limit: 50, offset: 0, search: 'draft' },
      expect.any(AbortSignal),
    );
    const input = wrapper.get('input');
    await input.trigger('focusout');
    expect(wrapper.get('input').element.value).toBe('  draft  ');
    await input.trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.find('input').exists()).toBe(false);
    const active = cache
      .getQueryCache()
      .find({ queryKey: ['records', 'WorkItem', 'trash'], type: 'active', exact: false });
    expect(active?.queryKey.at(-1)).toEqual({ limit: 50, offset: 0, search: '' });
  });

  it('hides cached rows and restoration after access is revoked, reporting the original error', async () => {
    const { wrapper, cache, trash } = await fixture();
    const error = new ApiError(403, 'ACCESS_DENIED', 'No access');
    trash.mockRejectedValueOnce(error);
    await cache.invalidateQueries({ queryKey: ['records', 'WorkItem', 'trash'] });
    await flushPromises();
    expect(wrapper.text()).not.toContain('Deleted draft');
    expect(wrapper.findAll('button').some((button) => button.text() === 'restore')).toBe(false);
    expect(notices.error).toHaveBeenCalledWith(error, expect.any(Object));
  });

  it('keeps the retained row when the server rejects a restore after its deadline', async () => {
    const { wrapper, restore } = await fixture();
    const error = new ApiError(410, 'TRASH_RETENTION_EXPIRED', 'Retention expired');
    restore.mockRejectedValueOnce(error);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'restore')!
      .trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Deleted draft');
    expect(notices.success).not.toHaveBeenCalled();
    expect(notices.error).toHaveBeenCalledExactlyOnceWith(error, {
      context: { objectKey: 'WorkItem', recordId: row.id },
    });
  });

  it('opens one trash with an explicit object choice and scopes the catalogue without merging partial pages', async () => {
    const { wrapper, trash } = await fixture(true, true, false);
    const options = () => wrapper.findAll('option:not([disabled])').map((option) => option.text());
    expect(options()).toEqual(['WorkItem', 'Task', 'TaskList', 'TaskListFolder', 'Tag']);
    expect(wrapper.text()).toContain('trashChooseObject');
    expect(trash).not.toHaveBeenCalled();
    await wrapper.get('select').setValue('WorkItem');
    await flushPromises();
    expect(trash).toHaveBeenCalledExactlyOnceWith(
      'WorkItem',
      { limit: 50, offset: 0, search: '' },
      expect.any(AbortSignal),
    );
    await wrapper.setProps({ scope: 'tasks' });
    await flushPromises();
    expect(options()).toEqual(['Task', 'TaskList', 'TaskListFolder', 'Tag']);
    expect(wrapper.text()).toContain('trashChooseObject');
    expect(wrapper.text()).not.toContain('Deleted draft');
    expect(trash).toHaveBeenCalledTimes(1);
    await wrapper.setProps({ scope: 'crm' });
    expect(options()).toEqual(['WorkItem']);
  });

  it.each(['crm', 'tasks'] as const)(
    'does not expose objects outside %s workspace access in All',
    async (workspace) => {
      access.crm = workspace === 'crm';
      access.tasks = workspace === 'tasks';
      const { wrapper, trash } = await fixture(true, true, false);
      expect(wrapper.findAll('option:not([disabled])').map((option) => option.text())).toEqual(
        workspace === 'crm' ? ['WorkItem'] : ['Task', 'TaskList', 'TaskListFolder', 'Tag'],
      );
      expect(trash).not.toHaveBeenCalled();
    },
  );
});
