import '../../src/styles/main.css';
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createRouter, createMemoryHistory } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import { addCollection } from '@iconify/vue';
import tabler from '@iconify-json/tabler/icons.json';
import { PhoneDefaultsApi, phoneDefaultsPort, phoneDefaultsKey } from '@core/fields/phone-defaults';
import type { IHttpClient } from '@core/http/i-http-client';
import { initialAppearance } from '@core/preferences/contracts';
import { createRuntime } from '../../src/bootstrap/runtime';
import ContactFieldsFixture from './ContactFieldsFixture.vue';

const runtime = createRuntime();
runtime.cache.setQueryData(['preferences'], {
  version: 1,
  values: {
    ...initialAppearance,
    language: new URLSearchParams(location.search).get('language') === 'en' ? 'en' : 'ru',
  },
});
addCollection(tabler);
let settings = {
  revision: 1,
  defaultCountry: 'RU',
  displayFormat: 'spaced',
  detectedCountry: 'RU',
  timeZone: 'Europe/Moscow',
};
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path !== '/api/configuration/phone-defaults')
      throw new Error(`Unexpected fixture request: ${path}`);
    if (options?.method === 'PUT') {
      const body = options.body as {
        expectedRevision: number;
        defaultCountry: string;
        displayFormat: string;
      };
      if (body.expectedRevision !== settings.revision) throw new Error('Conflict');
      settings = {
        ...settings,
        defaultCountry: body.defaultCountry,
        displayFormat: body.displayFormat,
        revision: settings.revision + 1,
      };
    }
    return decoder.parse(settings);
  },
};
runtime.cache.setQueryData(phoneDefaultsKey, settings);
const app = createApp(ContactFieldsFixture);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.provide(phoneDefaultsPort, new PhoneDefaultsApi(http));
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  }),
);
app.use(ui);
app.mount('#contact-fields');
