// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { routeNames, routePaths } from '@core/routing/routes';
import RecordCreatePage from '@core/records/views/RecordCreatePage.vue';

vi.mock('@core/records/views/RecordOpeningHost.vue', async () => {
  const { defineComponent, onBeforeUnmount } = await import('vue');
  const { useRouter } = await import('vue-router');
  return {
    default: defineComponent({
      name: 'OpeningHost',
      props: ['objectKey', 'context'],
      emits: ['created', 'close'],
      setup() {
        // The real creation form guards departure until its owner closes it.
        const remove = useRouter().beforeEach(() => false);
        onBeforeUnmount(remove);
      },
      template: '<div data-host />',
    }),
  };
});

async function setup() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: routePaths.recordCreate, name: routeNames.recordCreate, component: RecordCreatePage },
      {
        path: routePaths.recordDetail,
        name: routeNames.recordDetail,
        component: { template: '<div>Record</div>' },
      },
      {
        path: routePaths.records,
        name: routeNames.records,
        component: { template: '<div>List</div>' },
      },
    ],
  });
  await router.push('/records/Contact/new');
  const view = mount(RouterView, { global: { plugins: [router] } });
  await flushPromises();
  return { router, view, host: view.findComponent({ name: 'OpeningHost' }) };
}

describe('direct creation card navigation', () => {
  it('uses direct policy and removes the completed form before opening the created record', async () => {
    const { router, view, host } = await setup();
    expect(host.props()).toMatchObject({ context: 'direct', objectKey: 'Contact' });
    host.vm.$emit('created', { id: 'created-contact' });
    host.vm.$emit('close');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe(routeNames.recordDetail);
    expect(router.currentRoute.value.params['recordId']).toBe('created-contact');
    view.unmount();
  });

  it('closes a cancelled card before navigating back to the record list', async () => {
    const { router, view, host } = await setup();
    host.vm.$emit('close');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe(routeNames.records);
    expect(router.currentRoute.value.params['objectKey']).toBe('Contact');
    view.unmount();
  });
});
