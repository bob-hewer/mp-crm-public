// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { DOMWrapper, mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import PhoneDefaultsSettings from '@core/fields/views/PhoneDefaultsSettings.vue';
import PhoneFormatSettings from '@core/fields/views/PhoneFormatSettings.vue';
import { PhoneDefaultsApi, phoneDefaultsPort, phoneDefaultsKey } from '@core/fields/phone-defaults';
import type { IHttpClient } from '@core/http/i-http-client';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('ru') }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@core/ui/ErrorState.vue', () => ({ default: { template: '<div />' } }));

it('refreshes a pristine draft from the shared settings cache but preserves a local edit', async () => {
  const initial = {
    revision: 1,
    defaultCountry: 'RU',
    displayFormat: 'national',
    detectedCountry: 'RU',
    timeZone: 'Europe/Moscow',
  };
  const http: IHttpClient = {
    async request(_path, decoder) {
      return decoder.parse(initial);
    },
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(phoneDefaultsKey, initial);
  const wrapper = mount(PhoneDefaultsSettings, {
    attachTo: document.body,
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [phoneDefaultsPort as symbol]: new PhoneDefaultsApi(http) },
      stubs: { PhoneFormatSettings: true },
    },
  });
  try {
    const form = wrapper.findComponent(PhoneFormatSettings);
    cache.setQueryData(phoneDefaultsKey, { ...initial, revision: 2, displayFormat: 'spaced' });
    await flushPromises();
    expect(form.props('config')['displayFormat']).toBe('spaced');
    form.vm.$emit('change', { defaultCountry: 'RU', displayFormat: 'compact' });
    await flushPromises();
    cache.setQueryData(phoneDefaultsKey, { ...initial, revision: 3, displayFormat: 'parentheses' });
    await flushPromises();
    expect(form.props('config')['displayFormat']).toBe('compact');
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});

it('preserves a failed settings draft and explicitly reloads even an unchanged cached response before retry', async () => {
  let settings = {
    revision: 1,
    defaultCountry: 'RU',
    displayFormat: 'national',
    detectedCountry: 'RU',
    timeZone: 'Europe/Moscow',
  };
  const writes: unknown[] = [];
  const http: IHttpClient = {
    async request(_path, decoder, options) {
      if (options?.method === 'PUT') {
        writes.push(options.body);
        if (writes.length === 1) throw new Error('Network interrupted');
        const body = options.body as {
          expectedRevision: number;
          defaultCountry: string;
          displayFormat: string;
        };
        expect(body.expectedRevision).toBe(settings.revision);
        settings = { ...settings, ...body, revision: settings.revision + 1 };
      }
      return decoder.parse(settings);
    },
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(phoneDefaultsKey, settings);
  const wrapper = mount(PhoneDefaultsSettings, {
    attachTo: document.body,
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [phoneDefaultsPort as symbol]: new PhoneDefaultsApi(http) },
      stubs: { PhoneFormatSettings: true },
    },
  });
  try {
    const form = wrapper.findComponent(PhoneFormatSettings);
    form.vm.$emit('change', { defaultCountry: 'RU', displayFormat: 'compact' });
    await flushPromises();
    await wrapper.findAll('button')[0]!.trigger('click');
    await flushPromises();
    expect(form.props('config')['displayFormat']).toBe('compact');
    expect(wrapper.findAll('button')).toHaveLength(1);
    const reload = [
      ...document.querySelectorAll<HTMLButtonElement>('.field-error-tooltip button'),
    ].find((button) => button.textContent === 'reload');
    expect(reload).toBeDefined();
    await new DOMWrapper(reload!).trigger('click');
    await flushPromises();
    expect(form.props('config')['displayFormat']).toBe('national');
    form.vm.$emit('change', { defaultCountry: 'RU', displayFormat: 'spaced' });
    await flushPromises();
    await wrapper.findAll('button')[0]!.trigger('click');
    await flushPromises();
    expect(writes).toHaveLength(2);
    expect(cache.getQueryData(phoneDefaultsKey)).toMatchObject({
      revision: 2,
      displayFormat: 'spaced',
    });
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});
