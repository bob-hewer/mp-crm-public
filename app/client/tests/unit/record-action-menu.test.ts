// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordActionMenu from '@core/records/views/RecordActionMenu.vue';
import QuietButton from '@core/ui/QuietButton.vue';
import { recordActionsPort } from '@core/records/action-port';
import type { RecordEnvelope } from '@core/records/contracts';
import { object } from './fixtures';

const commands = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({ busy: ref(false), ...commands }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: {
    props: ['items'],
    template:
      '<div><slot /><button v-for="item in items.flat()" :key="item.label" @click="item.onSelect()">{{ item.label }}</button></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@core/ui/ConfirmDialog.vue', () => ({
  default: {
    props: ['open'],
    emits: ['confirm'],
    template: '<button v-if="open" data-confirm @click="$emit(\'confirm\')">Confirm</button>',
  },
}));

it('uses the shared record catalogue and confirms built-in commands against the latest record version', async () => {
  const metadata = { ...object(), actions: { read: true, archive: true, delete: true } };
  const record: RecordEnvelope = {
    objectKey: metadata.key,
    id: crypto.randomUUID(),
    version: 1,
    values: { name: 'Before' },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  const latest = { ...record, version: 3, values: { name: 'After' } };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(['records', metadata.key, 'one', record.id], latest);
  const list = vi.fn().mockResolvedValue({
    items: [
      {
        workflowId: crypto.randomUUID(),
        versionId: crypto.randomUUID(),
        key: 'approve',
        label: 'Approve',
        icon: 'check',
        color: 'primary',
        scope: 'record',
        target: 'record',
        position: 0,
      },
    ],
  });
  const invoke = vi.fn().mockResolvedValue({ runId: crypto.randomUUID(), status: 'queued' });
  commands.remove.mockImplementation(async (_record, _revision, removed?: () => void) => {
    removed?.();
    return true;
  });
  const wrapper = mount(RecordActionMenu, {
    props: { metadata, record },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordActionsPort as symbol]: { list, invoke } },
    },
  });
  await flushPromises();
  expect(wrapper.getComponent(QuietButton).props('icon')).toBe('i-tabler-dots-vertical');
  expect(wrapper.text()).not.toContain('Approve');
  expect(wrapper.text()).not.toContain('archive');
  await wrapper.get('button[aria-label="Действия с записью"]').trigger('click');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Approve')!
    .trigger('click');
  await flushPromises();
  expect(invoke.mock.calls[0]?.slice(1, 4)).toEqual([metadata.key, [record.id], 'record']);
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Удалить запись')!
    .trigger('click');
  expect(commands.remove).not.toHaveBeenCalled();
  await wrapper.get('[data-confirm]').trigger('click');
  await flushPromises();
  expect(commands.remove).toHaveBeenCalledWith(
    latest,
    metadata.modelRevision,
    expect.any(Function),
  );
  expect(wrapper.emitted('removed')).toHaveLength(1);
  wrapper.unmount();
  cache.clear();
});
