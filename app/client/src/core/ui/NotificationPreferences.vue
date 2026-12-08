<script setup lang="ts">
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { LocalizedError } from '@core/i18n/localized-error';
import { publicErrorDescription } from './notification-diagnostics';

import { computed, onMounted, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { usePreferences } from '@core/preferences/use-preferences';
import {
  defaultNotificationSettings,
  notificationCategories,
  type NotificationCategory,
} from '@core/preferences/notification-preferences';
import { requireInjection } from '@core/runtime/injection';
import { userNotificationsPort } from './user-notifications-api';
const uiText = useUiText();

const prefs = usePreferences();
const api = requireInjection(userNotificationsPort);
const settings = computed(() => prefs.values.value.notifications ?? defaultNotificationSettings);
const busy = ref(false);
const subscribed = ref(false);
const status = ref('');
const supported =
  window.isSecureContext &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window;
const labels: Record<NotificationCategory, string> = {
  get system() {
    return translateUi('uiSystemNotifications');
  },
  get responsible() {
    return translateUi('uiNotificationsAssignedToMe');
  },
  get creator() {
    return translateUi('uiNotificationsCreatedByMe');
  },
  get favorites() {
    return translateUi('uiFavoriteRecordsAndTasks');
  },
  get reminders() {
    return translateUi('taskReminders');
  },
};
onMounted(async () => {
  if (!supported) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription)
      subscribed.value = (await api.subscriptionStatus(subscription.endpoint)).enabled;
  } catch (error) {
    status.value = publicErrorDescription(error);
  }
});
async function device(enable: boolean) {
  busy.value = true;
  status.value = '';
  try {
    if (enable && (await Notification.requestPermission()) !== 'granted')
      throw new LocalizedError('uiAllowNotificationsInYourBrowserSettings');
    if (enable) {
      const { publicKey } = await api.pushConfig();
      if (!publicKey) throw new LocalizedError('uiSystemNotificationsAreNotConfiguredOnThe');
      await navigator.serviceWorker.register('/notification-sw.js');
      const registration = await navigator.serviceWorker.ready;
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: publicKey,
        }));
      await api.subscribe(subscription);
    } else {
      const registration = await navigator.serviceWorker.getRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        await api.unsubscribe(subscription.endpoint);
        await subscription.unsubscribe();
      }
    }
    subscribed.value = enable;
    return true;
  } catch (error) {
    status.value = publicErrorDescription(error);
    return false;
  } finally {
    busy.value = false;
  }
}
async function toggle(
  category: NotificationCategory,
  channel: 'popup' | 'push',
  value: boolean | 'indeterminate',
) {
  const checked = value === true;
  if (channel === 'push' && checked && !subscribed.value && !(await device(true))) return;
  const { categories } = settings.value;
  prefs.writer.patch({
    notifications: {
      ...settings.value,
      categories: { ...categories, [category]: { ...categories[category], [channel]: checked } },
    },
  });
}
function badge(value: boolean | 'indeterminate') {
  prefs.writer.patch({
    notifications: { ...settings.value, badge: value === true },
  });
}
</script>
<template>
  <section class="panel">
    <h2 class="font-semibold">{{ uiText('notifications') }}</h2>
    <UCheckbox
      class="my-3"
      :model-value="settings.badge"
      :label="uiText('uiShowTheUnreadCountOnTheInstalled')"
      @update:model-value="badge"
    />
    <table class="w-full text-sm">
      <thead>
        <tr>
          <th scope="col" class="text-left">{{ uiText('uiCategory') }}</th>
          <th scope="col">{{ uiText('uiInCRM') }}</th>
          <th scope="col">{{ uiText('uiSystemPushNotifications') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="category in notificationCategories"
          :key="category"
          class="border-t border-default"
        >
          <th scope="row" class="py-2 text-left font-normal">{{ labels[category] }}</th>
          <td v-for="channel in ['popup', 'push'] as const" :key="channel" class="text-center">
            <UCheckbox
              class="inline-flex"
              :model-value="settings.categories[category][channel]"
              :disabled="
                busy || (channel === 'push' && !supported && !settings.categories[category].push)
              "
              :aria-label="
                labels[category] +
                (channel === 'push' ? uiText('uiSystemPush') : uiText('uiInCRMLabel'))
              "
              @update:model-value="toggle(category, channel, $event)"
            />
          </td>
        </tr>
      </tbody>
    </table>
    <UButton
      v-if="supported"
      class="mt-3"
      variant="outline"
      :loading="busy"
      @click="device(!subscribed)"
    >
      {{ subscribed ? uiText('uiDisablePushOnThisDevice') : uiText('uiEnablePushOnThisDevice') }}
    </UButton>
    <p v-else class="mt-2 text-sm text-muted">
      {{ uiText('uiThisBrowserDoesNotSupportSystemPush') }}
    </p>
    <p v-if="status" role="alert" class="mt-2 text-sm">{{ status }}</p>
  </section>
</template>
