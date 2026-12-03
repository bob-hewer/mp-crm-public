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
import { HttpClient } from '@core/http/http-client';
import { RequestEpoch } from '@core/http/request-epoch';
const runtime = createRuntime();
const app = createApp({ render: () => h(UApp, null, { default: () => h(BackupPage) }) });
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(ui);
runtime.install(app);
const http = new HttpClient(
  (path, init) => fetch('/__backup_fixture__/' + String(path).split('/').pop(), init),
  new RequestEpoch(),
  { csrfToken: () => 'fixture', expired() {} },
);
app.provide(backupPort, new BackupApi(http));
app.mount('#backup');
