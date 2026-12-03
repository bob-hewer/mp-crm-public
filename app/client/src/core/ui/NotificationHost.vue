<script setup lang="ts">
import { h, watch } from 'vue';
import { requireInjection } from '@core/runtime/injection';
import { userNotificationsPort } from './user-notifications-api';
import { useSession } from '@core/auth/use-session';
import { usePreferences } from '@core/preferences/use-preferences';
import { useToast } from '@nuxt/ui/composables';
import { useLabels } from '@core/i18n/use-labels';
import { useNotificationHistory } from '@core/shell/ui-state';
import { useNotifications } from './use-notifications';
import NotificationTitle from './NotificationTitle.vue';
const api = requireInjection(userNotificationsPort);
const preferences = usePreferences();
const { user } = useSession();
watch(
  () => user.value?.id,
  () => {
    if ('clearAppBadge' in navigator) void navigator.clearAppBadge().catch(() => {});
  },
  { immediate: true, flush: 'sync' },
);
const history = useNotificationHistory();
const toast = useToast();
const notices = useNotifications();
const { t } = useLabels();
const shown = new Map<string, number>();
async function showSystemNotice(id: string, title: string) {
  const actor = user.value?.id;
  if (
    !actor ||
    !('Notification' in window) ||
    Notification.permission !== 'granted' ||
    !('serviceWorker' in navigator)
  )
    return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  if (!registration || !subscription) return;
  const { enabled } = await api.subscriptionStatus(subscription.endpoint);
  if (
    enabled &&
    actor === user.value?.id &&
    preferences.values.value.notifications?.categories.system.push
  )
    await registration.showNotification(t('app'), {
      body: title,
      icon: '/mp-crm-192.png',
      tag: 'mp-crm-local-' + id,
    });
}
watch(
  () => history.entries,
  (entries) => {
    for (const id of shown.keys()) if (!entries.some((entry) => entry.id === id)) shown.delete(id);
    for (const entry of [...entries].reverse()) {
      if (entry.restored) continue;
      if (shown.get(entry.id) === entry.repeats) continue;
      if (!shown.has(entry.id) && preferences.values.value.notifications?.categories.system.push) {
        // Rechecking a subscription can fail while the CRM is offline. The journal remains available.
        void showSystemNotice(entry.id, entry.title).catch(() => {});
      }
      shown.set(entry.id, entry.repeats);
      if (preferences.values.value.notifications?.categories.system.popup === false) continue;
      const copy = () => notices.copy(entry);
      toast.add({
        id: entry.id,
        title: h(NotificationTitle, {
          code: entry.httpStatus ? `HTTP ${entry.httpStatus}` : undefined,
          title: entry.title,
          copy: entry.success ? undefined : copy,
        }),
        description: entry.description || undefined,
        color: entry.success ? 'success' : entry.severity,
        onClick: entry.success
          ? undefined
          : () => {
              void copy();
            },
        actions: entry.action
          ? [
              {
                label: entry.action.label,
                color: 'neutral',
                onClick: () => entry.action?.execute(),
              },
            ]
          : entry.retry && entry.retryAvailable?.() !== false
            ? [
                {
                  label: t('retry'),
                  color: 'neutral',
                  onClick: (event: MouseEvent) => {
                    event.stopPropagation();
                    if (entry.retryAvailable?.() !== false) void entry.retry?.();
                  },
                },
              ]
            : undefined,
        ui: { description: 'line-clamp-2' },
      });
    }
    if (!entries.length) {
      shown.clear();
      toast.clear();
    }
  },
  { immediate: true },
);
</script>
<template><slot /></template>
