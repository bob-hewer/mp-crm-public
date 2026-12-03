// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { defineComponent, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import RecordOpeningHost from '@core/records/views/RecordOpeningHost.vue';
import { recordCardView } from '@core/records/record-card-view';

vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({
    data: ref({
      ui: {
        recordOpening: { relation: { view: 'full_modal' }, calendar: { create: 'full_drawer' } },
      },
    }),
  }),
}));
vi.mock('@core/records/views/RecordCardDialog.vue', () => ({
  default: {
    name: 'CardDialog',
    props: ['full', 'modal', 'active'],
    emits: ['close'],
    template: '<section><slot /></section>',
  },
}));
vi.mock('@core/records/views/RecordWorkspace.vue', () => ({
  default: { name: 'GenericWorkspace', template: '<div data-generic />' },
}));
vi.mock('@core/records/views/RecordCreate.vue', () => ({
  default: { name: 'CreateForm', props: ['presentation'], template: '<div data-create />' },
}));

it('preserves the native User card owner and its departure guard inside a relation modal', async () => {
  const leave = vi.fn(async () => false);
  const UserCard = defineComponent({
    props: ['recordId', 'page', 'managed'],
    emits: ['mode', 'close'],
    methods: { requestLeave: leave },
    template: '<div data-user />',
  });
  const view = mount(RecordOpeningHost, {
    props: { objectKey: 'User', recordId: 'user-1', context: 'relation' },
    global: {
      provide: {
        [recordCardView as symbol]: (key: string) => (key === 'User' ? UserCard : undefined),
      },
    },
  });
  const user = view.getComponent(UserCard);
  expect(user.props()).toMatchObject({ recordId: 'user-1', page: true, managed: true });
  expect(view.find('[data-generic]').exists()).toBe(false);
  const dialog = view.getComponent({ name: 'CardDialog' });
  expect(dialog.props()).toMatchObject({ full: true, modal: true });
  user.vm.$emit('mode', false);
  await flushPromises();
  expect(dialog.props()).toMatchObject({ full: false, modal: true });
  user.vm.$emit('close');
  await flushPromises();
  expect(leave).toHaveBeenCalledOnce();
  expect(view.emitted('close')).toBeUndefined();
  leave.mockResolvedValue(true);
  user.vm.$emit('close');
  await flushPromises();
  expect(view.emitted('close')).toHaveLength(1);
  view.unmount();
});

it('opens calendar creation with its independent mode and shared full layout', () => {
  const view = mount(RecordOpeningHost, { props: { objectKey: 'Contact', context: 'calendar' } });
  expect(view.getComponent({ name: 'CardDialog' }).props()).toMatchObject({
    full: true,
    modal: false,
  });
  expect(view.getComponent({ name: 'CreateForm' }).props('presentation')).toBe('full');
  view.unmount();
});
