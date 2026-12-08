// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { computed, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { recordsPort } from '@core/runtime/ports';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import ReservationEditor from '@core/resources/ReservationEditor.vue';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ timeZone: ref('UTC'), locale: ref('en'), t: (key: string) => key }),
}));
vi.mock('@core/records/use-record-queries', () => ({
  useObject: (key: () => string) => ({
    data: computed(() => (key() === 'Project' ? { objectId: 'crm-owner' } : undefined)),
    error: ref(null),
  }),
}));

it('loads boards for the selected section, clears the previous placement and sends the new task choice', async () => {
  const cache = new QueryClient();
  const taskBoards = vi.fn(async (id: string) => ({
    boards: [{ id: id + '-board', name: 'Recording', allowedTypeIds: ['call', 'review'] }],
    types: [
      { id: 'call', name: 'Call' },
      { id: 'review', name: 'Review' },
    ],
  }));
  const save = vi.fn().mockResolvedValue({});
  const wrapper = mount(ReservationEditor, {
    props: {
      catalog: {
        targets: [
          {
            id: 'studio',
            name: 'Studio',
            objectKey: 'PlanningResource',
            kind: 'place',
            sectionId: 'rooms',
            capacity: 1,
            version: 1,
            canReserve: true,
            canManage: false,
            showInCalendar: true,
            timeZone: 'UTC',
          },
        ],
        sections: [],
        modelRevisions: {},
      },
      targetIds: ['studio'],
      startAt: '2032-05-10T10:00:00Z',
      endAt: '2032-05-10T11:00:00Z',
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: { taskBoards },
        [resourcePlanningPort as symbol]: {
          save,
          sources: vi.fn(async () => ({
            lists: [{ id: 'list', name: 'List' }],
            objects: [{ objectKey: 'Project', label: 'Projects' }],
          })),
        },
      },
      stubs: {
        UModal: { template: '<section><slot name="body"/><slot name="footer"/></section>' },
        USelect: {
          props: ['modelValue', 'items'],
          template: `<select :value="modelValue" @change="$emit('update:modelValue',$event.target.value)"><option v-for="o in items" :value="o.value">{{o.label}}</option></select>`,
        },
        UInput: {
          props: ['modelValue'],
          template: `<input :value="modelValue" @input="$emit('update:modelValue',$event.target.value)" />`,
        },
        UButton: { template: '<button><slot/></button>' },
        RecordPicker: { name: 'RecordPicker', template: '<span/>' },
      },
    },
  });
  try {
    await wrapper.get('select').setValue('new');
    await flushPromises();
    await wrapper.findAll('select')[1]!.setValue('list:list');
    await flushPromises();
    await wrapper.get('[aria-label="Доска"]').setValue('list-board');
    await wrapper.get('[aria-label="Тип задачи"]').setValue('call');
    await wrapper.findAll('select')[1]!.setValue('object:Project');
    await flushPromises();
    expect(taskBoards.mock.calls.map(([owner]) => owner)).toEqual(['list', 'crm-owner']);
    expect(wrapper.find('[aria-label="Тип задачи"]').exists()).toBe(false);
    await wrapper.get('[aria-label="Доска"]').setValue('crm-owner-board');
    await wrapper.get('[aria-label="Тип задачи"]').setValue('review');
    wrapper
      .getComponent({ name: 'RecordPicker' })
      .vm.$emit('update:modelValue', { id: 'project', label: 'Album' });
    await wrapper.get('input').setValue('Mix');
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Сохранить')!
      .trigger('click');
    await flushPromises();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        newTask: {
          name: 'Mix',
          listId: undefined,
          boardId: 'crm-owner-board',
          typeId: 'review',
          context: { objectKey: 'Project', recordId: 'project' },
        },
      }),
      undefined,
    );
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});
