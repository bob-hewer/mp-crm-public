import '../../src/styles/main.css';
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import { addCollection } from '@iconify/vue';
import tabler from '@iconify-json/tabler/icons.json';
import { initialAppearance } from '@core/preferences/contracts';
import { routeNames } from '@core/routing/routes';
import { createRuntime } from '../../src/bootstrap/runtime';
import SettingsValidationFixture from './SettingsValidationFixture.vue';

const runtime = createRuntime();
runtime.cache.setQueryData(['preferences'], { version: 1, values: initialAppearance });
addCollection(tabler);
const app = createApp(SettingsValidationFixture);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      {
        path: '/workflow/:workflowId',
        name: routeNames.workflowEditor,
        component: { template: '<div />' },
      },
    ],
  }),
);
app.use(ui);
app.mount('#settings-validation');
