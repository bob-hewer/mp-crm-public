// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick, reactive, ref } from 'vue';
import ResourcePlanningPage from '@platform/tasks/ResourcePlanningPage.vue';
import { taskResourceRoute } from '@core/routing/routes';

const section = { id: 'equipment-id', name: 'Оборудование', kind: 'equipment' };
const route = reactive({
  name: 'tasks',
  params: { section: 'resources', listId: '' },
  query: {} as Record<string, string>,
});
const replace = vi.fn();
const push = vi.fn();
const invalidateQueries = vi.fn();
const allowed = ref({ actions: { create: true } });
vi.mock('vue-router', () => ({ useRouter: () => ({ replace, push }), useRoute: () => route }));
vi.mock('@tanstack/vue-query', () => ({
  useQuery: () => ({
    data: ref({ sections: [section], targets: [] }),
    error: ref(null),
    isPending: ref(false),
  }),
  useQueryClient: () => ({ invalidateQueries }),
}));
vi.mock('@core/records/use-record-queries', () => ({ useObject: () => ({ data: allowed }) }));
vi.mock('@core/runtime/injection', () => ({ requireInjection: () => ({}) }));

function open() {
  return mount(ResourcePlanningPage, {
    global: {
      stubs: {
        PageHeader: { template: '<header><slot name="actions" /></header>' },
        UDropdownMenu: {
          props: ['items'],
          template:
            '<div><button v-for="item in items" :key="item.label" @click="item.onSelect()">{{ item.label }}</button></div>',
        },
        UButton: { template: '<button><slot /></button>' },
        UModal: { props: ['open'], template: '<div v-if="open"><slot name="body" /></div>' },
        ResourceCalendar: {
          name: 'ResourceCalendar',
          template: '<div><slot name="actions"/></div>',
        },
        CalendarRecordDialog: true,
        RecordCreate: {
          name: 'RecordCreate',
          props: ['objectKey', 'initialValues'],
          emits: ['created'],
          template: '<div />',
        },
      },
    },
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  route.params.listId = '';
  route.query = {};
  allowed.value = { actions: { create: true } };
});
it('selects the first section and consumes the create command, then opens the newly created section', async () => {
  route.query = { createSection: '1', keep: 'yes' };
  const page = open();
  expect(replace).toHaveBeenCalledWith({
    name: 'tasks',
    params: { section: 'resources', listId: section.id },
    query: { keep: 'yes' },
  });
  const form = page.getComponent({ name: 'RecordCreate' });
  expect(form.props('objectKey')).toBe('ResourceSection');
  form.vm.$emit('created', { id: 'created-section' });
  await flushPromises();
  expect(push).toHaveBeenCalledWith(taskResourceRoute('created-section'));
  page.unmount();
});
it('keeps inaccessible sections unavailable and checks ACL before opening creation', () => {
  route.params.listId = 'unknown';
  route.query = { createSection: '1' };
  allowed.value = { actions: { create: false } };
  const page = open();
  expect(page.text()).toContain('Раздел недоступен.');
  expect(page.findComponent({ name: 'RecordCreate' }).exists()).toBe(false);
  expect(replace).toHaveBeenCalledWith({ query: {} });
  page.unmount();
});
it.each([
  ['equipment', 'PlanningResource', false],
  ['place', 'PlanningResource', true],
  ['person', 'Performer', true],
])('creates %s with its calendar default and current section', async (kind, objectKey, shown) => {
  const previous = section.kind;
  section.kind = String(kind);
  route.params.listId = section.id;
  const page = open();
  try {
    await page
      .findAll('button')
      .find((button) => button.text() === 'Создать ресурс')!
      .trigger('click');
    await nextTick();
    const form = page.getComponent({ name: 'RecordCreate' });
    expect(form.props('objectKey')).toBe(objectKey);
    expect(form.props('initialValues')).toEqual({ section: section.id, showInCalendar: shown });
  } finally {
    page.unmount();
    section.kind = previous;
  }
});

it('opens a scheduled task over the resource calendar without navigating away', async () => {
  route.params.listId = section.id;
  const page = open();
  page.getComponent({ name: 'ResourceCalendar' }).vm.$emit('open-task', 'scheduled-task');
  await nextTick();
  const dialog = page.getComponent({ name: 'CalendarRecordDialog' });
  expect(dialog.props()).toMatchObject({ objectKey: 'Task', recordId: 'scheduled-task' });
  expect(push).not.toHaveBeenCalled();
  page.unmount();
});
