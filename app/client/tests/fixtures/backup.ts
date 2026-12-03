import '../../src/styles/main.css';
import { createApp, h } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import BackupPage from '@platform/identity/views/BackupPage.vue';
import { BackupApi } from '@platform/identity/application/backup-api';
import { backupPort } from '@platform/identity/ports';
import type { IHttpClient } from '@core/http/i-http-client';
const runtime = createRuntime();
const app = createApp({ render: () => h(UApp, null, { default: () => h(BackupPage) }) });
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(ui);
runtime.install(app);
const http: IHttpClient = {
  async request(path, decoder, options) {
    const operation = path.split('/').pop();
    const response = await fetch('/__backup_fixture__/' + operation, {
      method: options?.method ?? 'GET',
      body: options?.body ? JSON.stringify(options.body) : undefined,
    });
    return decoder.parse(
      options?.responseType === 'blob' ? await response.blob() : await response.json(),
    );
  },
};
app.provide(backupPort, new BackupApi(http));
app.mount('#backup');
