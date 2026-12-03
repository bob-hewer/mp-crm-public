// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import TaskGantt from '@platform/tasks/TaskGantt.vue';
import { field, object } from './fixtures';
import type { RecordEnvelope } from '@core/records/contracts';

const { update } = vi.hoisted(() => ({ update: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({ busy: ref(false), update }),
}));
vi.mock('@core/records/use-task-boards', () => ({ useTaskBoards: () => ({ data: ref() }) }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ locale: ref('ru'), timeZone: ref('UTC'), field: () => 'Задача' }),
}));
vi.mock('@dizzy_yakov/vue-gantt', () => ({
  Gantt: defineComponent({
    name: 'TestChart',
    props: ['rows'],
    emits: ['resize'],
    template: '<div />',
    methods: { scrollToTask() {} },
  }),
}));

it('keeps the opposite edge during an hourly start resize', async () => {
  const metadata = object([field()]);
  metadata.actions.update = true;
  const row: RecordEnvelope = {
    objectKey: 'Task',
    id: crypto.randomUUID(),
    version: 1,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
    createdBy: null,
    updatedBy: null,
    values: {
      name: 'Запись',
      startAt: '2026-11-29T10:00:00Z',
      scheduledEndAt: '2026-11-29T13:00:00Z',
    },
  };
  const wrapper = mount(TaskGantt, {
    props: { metadata, rows: [row] },
    global: { stubs: { UButton: { template: '<button><slot/></button>' } } },
  });
  await wrapper
    .findAll('button')
    .find((b) => b.text() === 'Час')!
    .trigger('click');
  wrapper.findComponent({ name: 'TestChart' }).vm.$emit('resize', {
    id: row.id,
    task: { start: new Date('2026-11-29T10:00:00'), end: new Date('2026-11-29T13:00:00') },
    start: new Date('2026-11-29T09:00:00'),
    end: new Date('2026-11-29T13:00:00'),
  });
  expect(update).toHaveBeenCalledWith(
    row,
    { startAt: '2026-11-29T09:00:00Z', scheduledEndAt: '2026-11-29T13:00:00Z' },
    metadata.modelRevision,
  );
  wrapper.unmount();
});
