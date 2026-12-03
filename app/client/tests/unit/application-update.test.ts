// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { effectScope, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import ApplicationUpdate from '@core/ui/ApplicationUpdate.vue';
import { useDraftUnloadGuard } from '@core/forms/use-draft-unload-guard';

it('requires reload on a revision change even after a dismissal attempt', async () => {
  const meta = document.createElement('meta');
  meta.name = 'mp-crm-revision';
  meta.content = 'installed';
  document.head.append(meta);
  const revision = 'next';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({ revision }) })),
  );
  const wrapper = mount(ApplicationUpdate, {
    global: {
      stubs: {
        UModal: {
          name: 'UModal',
          props: ['open'],
          template: '<section v-if="open"><slot name="footer" /></section>',
        },
        UButton: { props: ['label'], template: '<button>{{ label }}</button>' },
      },
    },
  });
  try {
    await flushPromises();
    expect(wrapper.findAll('button').map((button) => button.text())).toEqual(['Перезагрузить']);
    wrapper.getComponent({ name: 'UModal' }).vm.$emit('update:open', false);
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(wrapper.get('button').text()).toBe('Перезагрузить');
  } finally {
    wrapper.unmount();
    meta.remove();
    vi.unstubAllGlobals();
  }
});

it('requests browser confirmation while any mounted draft is active', () => {
  const dirty = ref(false);
  const scope = effectScope();
  scope.run(() => useDraftUnloadGuard(() => dirty.value));
  const allowsUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  expect(allowsUnload()).toBe(true);
  dirty.value = true;
  expect(allowsUnload()).toBe(false);
  dirty.value = false;
  expect(allowsUnload()).toBe(true);
  dirty.value = true;
  scope.stop();
  expect(allowsUnload()).toBe(true);
});
