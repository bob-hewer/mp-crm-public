// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { defineComponent, nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import App from '../../src/bootstrap/App.vue';
import { createStartupState } from '../../src/bootstrap/startup-state';
import { ApiError } from '@core/http/errors';
import { factoryLabels } from '@core/i18n/factory-labels';

const { wording } = vi.hoisted(() => ({
  wording: { app: 'Studio CRM', 'nuxt.modal.close': 'Close this dialog' } as Record<string, string>,
}));
vi.mock('@core/i18n/use-labels', async () => {
  const { ref } = await import('vue');
  return {
    useLabels: () => ({
      locale: ref('en'),
      t: (key: string) => wording[key] ?? factoryLabels.en.common[key] ?? key,
    }),
  };
});
vi.mock('@nuxt/ui/components/App.vue', () => ({
  default: {
    props: ['locale'],
    template: '<div :aria-label="locale.messages.modal.close"><slot /></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@core/ui/NotificationHost.vue', () => ({ default: { template: '<div><slot /></div>' } }));
vi.mock('@core/ui/NotificationCenter.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@core/ui/ApplicationUpdate.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@platform/automations/views/InlineWorkflowForms.vue', () => ({
  default: { template: '<div />' },
}));

it('explains startup failure and copies only the safe diagnostics', async () => {
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const startup = createStartupState();
  startup.error.value = new ApiError(503, 'HTTP_ERROR', 'internal-only text', 'request-1');
  const wrapper = mount(App, {
    props: { startup },
    attachTo: document.body,
    global: { plugins: [createPinia()] },
  });
  try {
    await nextTick();
    expect(document.title).toBe('Studio CRM');
    expect(document.documentElement.lang).toBe('en');
    expect(wrapper.attributes('aria-label')).toBe('Close this dialog');
    const main = wrapper.get('main');
    expect(main.get('[role="alert"] h1').text()).toBe(factoryLabels.en.common['error.E501.title']);
    await flushPromises();
    expect(document.activeElement).toBe(main.get('h1').element);
    expect(main.findAll('button').map((button) => button.text())).toEqual([
      factoryLabels.en.common['reload'],
      factoryLabels.en.common['copyDiagnostics'],
    ]);
    await main.findAll('button')[1]!.trigger('click');
    await flushPromises();
    expect(main.get('[role="status"]').text()).toBe(factoryLabels.en.common['diagnosticsCopied']);
    expect(writeText).toHaveBeenCalledOnce();
    const diagnostics = writeText.mock.calls[0]?.[0] ?? '';
    expect(JSON.parse(diagnostics)).toMatchObject({ code: 'E501', requestId: 'request-1' });
    expect(diagnostics).not.toContain('internal-only text');
  } finally {
    wrapper.unmount();
    writeText.mockRestore();
  }
});

it('replaces the route with an actionable error after a render failure', async () => {
  const startup = createStartupState();
  startup.pending.value = false;
  const failRender = (): never => {
    throw new Error('render failure details');
  };
  const brokenRoute = defineComponent({
    render() {
      return failRender();
    },
  });
  const wrapper = mount(App, {
    props: { startup },
    global: { plugins: [createPinia()], stubs: { RouterView: brokenRoute } },
  });
  try {
    await flushPromises();
    const alert = wrapper.get('main [role="alert"]');
    expect(alert.get('h1').text()).toBe(factoryLabels.en.common['renderError']);
    expect(alert.text()).not.toContain('render failure details');
    expect(wrapper.get('main button').text()).toBe(factoryLabels.en.common['reload']);
  } finally {
    wrapper.unmount();
  }
});
