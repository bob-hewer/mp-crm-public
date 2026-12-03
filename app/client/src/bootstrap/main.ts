import '@fontsource/inter/cyrillic-400.css';
import '@fontsource/inter/cyrillic-500.css';
import '@fontsource/inter/cyrillic-600.css';
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '../styles/main.css';
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import App from './App.vue';
import { createRuntime } from './runtime';
import { createApplicationRouter } from './router';
import { createStartupState } from './startup-state';
import { useNotificationHistory } from '@core/shell/ui-state';

const startup = createStartupState();
const runtime = createRuntime();
const pinia = createPinia();
const notifications = useNotificationHistory(pinia);
const stopNotifications = runtime.session.onExpired(() => notifications.clear());
const router = createApplicationRouter(runtime.session, startup, runtime.prepareLive);
const app = createApp(App, { startup });

app.use(pinia);
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.use(router);
app.use(ui);
app.config.errorHandler = (error) => {
  startup.error.value = error;
  startup.pending.value = false;
};
router.afterEach(() => runtime.syncLive());
void router.isReady().then(() => runtime.syncLive());
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    runtime.stopLive();
    stopNotifications();
  });
app.mount('#app');
