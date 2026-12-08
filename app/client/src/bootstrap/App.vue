<script setup lang="ts">
import { computed, onErrorCaptured, ref, shallowRef, watch, watchEffect } from 'vue';
import { RouterView } from 'vue-router';
import UApp from '@nuxt/ui/components/App.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import InlineWorkflowForms from '@platform/automations/views/InlineWorkflowForms.vue';
import ApplicationUpdate from '@core/ui/ApplicationUpdate.vue';
import PageMessageHost from '@core/ui/PageMessageHost.vue';
import NotificationHost from '@core/ui/NotificationHost.vue';
import NotificationCenter from '@core/ui/NotificationCenter.vue';
import { useApplicationScrollbars } from '@core/ui/scrollbar';
import { useNotifications } from '@core/ui/use-notifications';
import { ru, en } from '@nuxt/ui/locale';
import { useLabels } from '@core/i18n/use-labels';
import { provideUiText } from '@core/i18n/ui-text';
import type { NotificationEntry } from '@core/shell/ui-state';
import type { StartupState } from './startup-state';
const props = defineProps<{
  startup: StartupState;
}>();
const labels = useLabels();
useApplicationScrollbars();
provideUiText(labels.t, () => labels.locale.value);
const nuxtLabelGroups = [
  'alert',
  'authForm',
  'calendar',
  'drawer',
  'dropdownMenu',
  'fileUpload',
  'inputMenu',
  'modal',
  'selectMenu',
  'slideover',
  'toast',
] as const;
const componentLocale = computed(() => {
  const base = labels.locale.value.startsWith('ru') ? ru : en;
  const groups = nuxtLabelGroups.map((group) => {
    const messages = Object.fromEntries(
      Object.entries(base.messages[group]).map(([part, fallback]) => {
        const key = `nuxt.${group}.${part}`;
        const caption = labels.t(key);
        return [part, caption === key ? fallback : caption];
      }),
    );
    return [group, messages];
  });
  return { ...base, messages: { ...base.messages, ...Object.fromEntries(groups) } };
});
watchEffect(() => {
  document.title = labels.t('app');
  document.documentElement.lang = labels.locale.value;
});
const notices = useNotifications();
const failure = ref(false);
const failureNotice = shallowRef<NotificationEntry>();
const failureHeading = ref<HTMLElement>();
const copied = ref(false);
const failed = computed(() => failure.value || props.startup.error.value !== undefined);
watch(failureHeading, (heading) => heading?.focus(), { flush: 'post' });
onErrorCaptured((error) => {
  failure.value = true;
  failureNotice.value = notices.error(error, {
    presentation: {
      humanCode: 'E604',
      title: labels.t('renderError'),
      description: labels.t('renderErrorHelp'),
      severity: 'error',
    },
    retry: reload,
  });
  return false;
});
watch(
  () => props.startup.error.value,
  (error) => {
    if (error !== undefined) failureNotice.value = notices.error(error, { retry: reload });
  },
  { immediate: true },
);
function reload() {
  window.location.reload();
}
async function copyFailure() {
  if (failureNotice.value) copied.value = await notices.copy(failureNotice.value);
}
</script>
<template>
  <UApp :locale="componentLocale">
    <NotificationHost>
      <main v-if="failed" class="min-h-screen bg-default p-4 sm:p-6">
        <div class="flex justify-end"><NotificationCenter /></div>
        <section class="mx-auto mt-12 max-w-xl space-y-4" aria-labelledby="application-error">
          <div role="alert">
            <h1
              id="application-error"
              ref="failureHeading"
              tabindex="-1"
              class="text-xl font-semibold"
            >
              {{
                failure
                  ? labels.t('renderError')
                  : (failureNotice?.title ?? labels.t('renderError'))
              }}
            </h1>
            <p class="mt-2 text-muted">
              {{
                failure
                  ? labels.t('renderErrorHelp')
                  : failureNotice?.description || labels.t('renderErrorHelp')
              }}
            </p>
          </div>
          <div class="flex flex-wrap gap-2">
            <UButton icon="i-tabler-refresh" @click="reload">{{ labels.t('reload') }}</UButton>
            <UButton
              v-if="failureNotice"
              color="neutral"
              variant="outline"
              icon="i-tabler-copy"
              @click="copyFailure"
            >
              {{ labels.t('copyDiagnostics') }}
            </UButton>
          </div>
          <p v-if="copied" role="status" class="text-sm text-muted">
            {{ labels.t('diagnosticsCopied') }}
          </p>
        </section>
      </main>
      <div
        v-else-if="startup.pending.value"
        class="grid min-h-screen place-items-center bg-default text-muted"
        role="status"
      >
        {{ labels.t('loadingSession') }}
      </div>
      <template v-else><RouterView /><InlineWorkflowForms /></template>
    </NotificationHost>
    <PageMessageHost />
    <ApplicationUpdate />
  </UApp>
</template>
