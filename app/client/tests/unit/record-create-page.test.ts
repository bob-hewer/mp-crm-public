// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, expect, it, vi } from 'vitest';
import { recordDetailRoute, recordsRoute } from '@core/routing/routes';
import RecordCreatePage from '@core/records/views/RecordCreatePage.vue';

const navigation = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const route = vi.hoisted(() => ({ params: { objectKey: 'Order' } }));
vi.mock('vue-router', () => ({ useRoute: () => route, useRouter: () => navigation }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, entity: (key: string) => key }),
}));
vi.mock('@core/records/views/RecordOpeningHost.vue', () => ({
  default: { name: 'RecordOpeningHost', emits: ['created', 'close'], template: '<div />' },
}));

beforeEach(() => vi.clearAllMocks());

it.each(['Order', 'Task'])('opens the saved %s through its canonical route', async (key) => {
  route.params.objectKey = key;
  const page = mount(RecordCreatePage, { global: { stubs: { PageHeader: true } } });
  page.getComponent({ name: 'RecordOpeningHost' }).vm.$emit('created', { id: 'record-id' });
  await flushPromises();
  expect(navigation.replace).toHaveBeenCalledWith(recordDetailRoute(key, 'record-id'));
  page.unmount();
});

it('returns to the object list when creation is cancelled', async () => {
  route.params.objectKey = 'Order';
  const page = mount(RecordCreatePage, { global: { stubs: { PageHeader: true } } });
  page.getComponent({ name: 'RecordOpeningHost' }).vm.$emit('close');
  await flushPromises();
  expect(navigation.push).toHaveBeenCalledWith(recordsRoute('Order'));
  page.unmount();
});
