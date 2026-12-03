<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { useToast } from '@nuxt/ui/composables';
import { usePreferences } from '@core/preferences/use-preferences';
import {
  defaultNotificationSettings,
  type NotificationCategory,
} from '@core/preferences/notification-preferences';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useInfiniteQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useSession } from '@core/auth/use-session';
import { requireInjection } from '@core/runtime/injection';
import { recordDetailRoute, tasksRoute } from '@core/routing/routes';
import { useNotificationHistory } from '@core/shell/ui-state';
import { useNotifications } from './use-notifications';
import { useVisibleNotifications } from './use-visible-notifications';
import { acknowledgeVisibleBatch } from './acknowledge-visible-batch';
import NotificationTitle from './NotificationTitle.vue';
import ErrorState from './ErrorState.vue';
import { userNotificationsPort } from './user-notifications-api';
const uiText = useUiText();
const toast = useToast();
const preferences = usePreferences();
const settings = computed(
  () => preferences.values.value.notifications ?? defaultNotificationSettings,
);
const history = useNotificationHistory();
const notices = useNotifications();
const { t, field } = useLabels();
const { user } = useSession();
const api = requireInjection(userNotificationsPort);
const cache = useQueryClient();
const open = ref(false);
const pending = ref(false);
const key = computed(() => ['user-notifications', user.value?.id] as const);
const inbox = useInfiniteQuery({
  queryKey: key,
  enabled: computed(() => !!user.value),
  queryFn: ({ signal, pageParam }) => api.recent(signal, pageParam),
  initialPageParam: 0,
  getNextPageParam: (last) => last.nextOffset ?? undefined,
  refetchInterval: 30_000,
});
const serverEntries = computed(() => [
  ...new Map(
    (inbox.data.value?.pages.flatMap((p) => p.items) ?? []).map((entry) => [entry.id, entry]),
  ).values(),
]);
const recentPage = computed(() => inbox.data.value?.pages[0]?.items);
function notificationTaskTitle(entry: (typeof serverEntries.value)[number]): string | undefined {
  if (entry.kind === 'workflow_request' && entry.payload.titleKey) {
    const text = t(entry.payload.titleKey);
    if (text !== entry.payload.titleKey) return text;
  }
  return 'title' in entry.payload ? (entry.payload.title ?? undefined) : undefined;
}
let newest = -Infinity;
let previousIds: Set<string> | undefined;
watch(
  () => user.value?.id,
  () => {
    previousIds = undefined;
    newest = -Infinity;
  },
  { flush: 'sync' },
);
watch(
  recentPage,
  (page) => {
    if (!page) return;
    const previous = previousIds;
    const cutoff = newest;
    newest = Math.max(newest, ...page.map((entry) => Date.parse(entry.createdAt)));
    previousIds = new Set(page.map(({ id }) => id));
    if (!previous) return;
    for (const entry of [...page].reverse()) {
      if (entry.read || previous.has(entry.id) || Date.parse(entry.createdAt) < cutoff) continue;
      const categories: NotificationCategory[] =
        entry.categories ??
        (entry.kind === 'record_feed'
          ? ['favorites']
          : entry.kind === 'task_reminder' || entry.kind === 'task_digest'
            ? ['reminders']
            : ['system']);
      if (!categories.some((category) => settings.value.categories[category].popup)) continue;
      let title: string;
      switch (entry.kind) {
        case 'record_feed':
          title = translateUi('uiRecordChanges');
          break;
        case 'task_reminder':
          title = t('taskReminderNotification');
          break;
        case 'task_digest':
          title = t('taskDailyDigest');
          break;
        case 'workflow_request':
          title = translateUi('uiActionRequired');
          break;
        case 'resource_conflict':
          title = translateUi('uiScheduleChange');
          break;
      }
      toast.add({
        id: entry.id,
        title,
        description: notificationTaskTitle(entry),
        onClick: () => change(true),
      });
    }
  },
  { immediate: true },
);
const entries = computed(() =>
  [
    ...serverEntries.value.map((entry) => ({
      source: 'server' as const,
      timestamp: entry.createdAt,
      entry,
    })),
    ...history.entries.map((entry) => ({
      source: 'local' as const,
      timestamp: entry.timestamp,
      entry,
    })),
  ].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)),
);
const unread = computed(
  () =>
    (inbox.data.value?.pages[0]?.unreadCount ??
      serverEntries.value.filter((entry) => !entry.read).length) +
    history.entries.filter((entry) => !entry.read).length,
);

watch(
  () =>
    user.value && preferences.data.value && settings.value.badge
      ? inbox.data.value?.pages[0]?.unreadCount
      : 0,
  (count) => {
    if (count === undefined || !('setAppBadge' in navigator && 'clearAppBadge' in navigator))
      return;
    // Some browsers expose the API even where the OS does not support badges.
    void (count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {});
  },
  { immediate: true, flush: 'sync' },
);

async function acknowledge(ids: string[], dismiss: boolean) {
  if (!ids.length || pending.value) return;
  const queryKey = key.value;
  pending.value = true;
  try {
    for (let i = 0; i < ids.length; i += 100) await api.acknowledge(ids.slice(i, i + 100), dismiss);
    await cache.invalidateQueries({ queryKey, exact: true });
  } catch (cause) {
    notices.error(cause);
  } finally {
    pending.value = false;
  }
}

function change(value: boolean) {
  open.value = value;
  if (value) {
    if (user.value) void inbox.refetch();
  }
}

function clear() {
  history.clear();
  void acknowledge(
    serverEntries.value.map((entry) => entry.id),
    true,
  );
}

const listElement = ref<HTMLElement>();
const awaiting = new Set<string>();
let generation = 0;
function resetAcknowledgements() {
  generation++;
  awaiting.clear();
}
watch(() => user.value?.id, resetAcknowledgements, { flush: 'sync' });
onBeforeUnmount(resetAcknowledgements);
let acknowledging = false;
async function flushVisible() {
  if (acknowledging || !awaiting.size) return;
  acknowledging = true;
  try {
    while (awaiting.size) {
      const ids = [...awaiting].slice(0, 100);
      for (const id of ids) awaiting.delete(id);
      const current = generation;
      try {
        await acknowledgeVisibleBatch(
          () => api.acknowledge(ids, false),
          () => current === generation,
        );
      } catch (error) {
        if (current === generation) notices.error(error);
      }
    }
    await cache.invalidateQueries({ queryKey: key.value, exact: true });
  } catch (error) {
    notices.error(error);
  } finally {
    acknowledging = false;
  }
}
useVisibleNotifications(listElement, open, entries, (id, source) => {
  if (source === 'local') history.markRead(id);
  else {
    awaiting.add(id);
    queueMicrotask(() => void flushVisible());
  }
});
async function readAll() {
  history.markRead();
  try {
    await api.markAllRead();
    await inbox.refetch();
  } catch (error) {
    notices.error(error);
  }
}
</script>
<template>
  <UPopover :open="open" :content="{ align: 'end' }" @update:open="change">
    <UButton
      icon="i-tabler-bell"
      color="neutral"
      variant="ghost"
      size="sm"
      :aria-label="
        unread
          ? `${t('notificationCenter')}. ${t('unreadNotifications').replace('{count}', String(unread))}`
          : t('notificationCenter')
      "
      ><span v-if="unread" class="text-xs">{{ unread }}</span></UButton
    >
    <template #content>
      <section class="w-[min(420px,calc(100vw-24px))] p-4" :aria-label="t('notifications')">
        <div class="flex items-center justify-between gap-3">
          <h2 class="font-semibold">{{ t('notifications') }}</h2>
          <UButton
            v-if="unread || inbox.hasNextPage.value"
            variant="ghost"
            size="xs"
            @click="readAll"
            >{{ uiText('uiMarkAllAsRead') }}</UButton
          >
          <UButton
            v-if="entries.length"
            color="neutral"
            variant="ghost"
            size="xs"
            :disabled="pending"
            @click="clear"
            >{{
              inbox.hasNextPage.value ? uiText('uiDeleteLoadedNotifications') : t('clear')
            }}</UButton
          >
        </div>
        <ErrorState v-if="inbox.error.value" :error="inbox.error.value" @retry="inbox.refetch()" />
        <p
          v-if="!entries.length && !inbox.error.value"
          class="py-10 text-center text-sm text-muted"
        >
          {{ t('noNotifications') }}
        </p>
        <ul
          ref="listElement"
          v-if="entries.length"
          class="mt-3 max-h-[min(60vh,600px)] space-y-3 overflow-y-auto"
        >
          <li
            v-for="{ source, entry, timestamp } in entries"
            :key="`${source}:${entry.id}`"
            :data-source="source"
            :data-id="entry.id"
            :data-read="entry.read"
            class="rounded-lg border border-default p-3"
          >
            <template v-if="source === 'server'">
              <template v-if="entry.kind === 'task_reminder'">
                <NotificationTitle :title="t('taskReminderNotification')" />
                <UButton
                  variant="link"
                  class="px-0 text-left"
                  :to="tasksRoute('all', entry.payload.taskId)"
                  @click="change(false)"
                >
                  {{ entry.payload.title || t('taskOverview') }}
                </UButton>
              </template>
              <template v-else-if="entry.kind === 'record_feed'">
                <NotificationTitle :title="uiText('uiRecordChanges')" />
                <UButton
                  variant="link"
                  :to="
                    recordDetailRoute(
                      entry.payload.objectKey,
                      entry.payload.recordId,
                      'notification',
                    )
                  "
                  @click="change(false)"
                  >{{
                    entry.payload.fields.map((f) => field(entry.payload.objectKey, f)).join(', ')
                  }}</UButton
                >
              </template>
              <template
                v-else-if="entry.kind === 'workflow_request' || entry.kind === 'resource_conflict'"
              >
                <NotificationTitle
                  :title="
                    entry.kind === 'workflow_request'
                      ? uiText('uiActionRequired')
                      : uiText('uiScheduleChange')
                  "
                />
                <UButton
                  variant="link"
                  :to="tasksRoute('all', entry.payload.taskId)"
                  @click="change(false)"
                  >{{ notificationTaskTitle(entry) || uiText('uiOpenTask') }}</UButton
                >
              </template>
              <template v-else>
                <NotificationTitle :title="t('taskDailyDigest')" />
                <p class="mt-1 text-sm">
                  {{ t('taskDigestOverdue').replace('{count}', String(entry.payload.overdue)) }}
                </p>
                <UButton
                  variant="link"
                  class="px-0"
                  :to="tasksRoute('today')"
                  @click="change(false)"
                >
                  {{ t('taskDigestToday').replace('{count}', String(entry.payload.today)) }}
                </UButton>
              </template>
              <time class="block mt-2 text-xs text-muted" :datetime="timestamp">{{
                new Date(timestamp).toLocaleString()
              }}</time>
            </template>
            <template v-else>
              <NotificationTitle
                :code="entry.httpStatus ? `HTTP ${entry.httpStatus}` : undefined"
                :title="
                  entry.restored &&
                  t(`error.${entry.humanCode}.title`) !== `error.${entry.humanCode}.title`
                    ? t(`error.${entry.humanCode}.title`)
                    : entry.title
                "
                :copy="entry.success ? undefined : () => notices.copy(entry)"
              />
              <p v-if="entry.description" class="mt-1 whitespace-pre-wrap text-sm text-muted">
                {{ entry.description }}
              </p>
              <div class="mt-2 flex items-center justify-between gap-2 text-xs text-muted">
                <time :datetime="entry.timestamp">{{
                  new Date(entry.timestamp).toLocaleTimeString()
                }}</time>
                <span v-if="entry.repeats > 1">{{
                  t('notificationRepeats').replace('{count}', String(entry.repeats))
                }}</span>
                <UButton
                  v-if="entry.action"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  @click="entry.action.execute()"
                  >{{ entry.action.label }}</UButton
                >
                <UButton
                  v-if="entry.retry && entry.retryAvailable?.() !== false"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  @click="entry.retry?.()"
                  >{{ t('retry') }}</UButton
                >
              </div>
            </template>
            <UButton
              variant="ghost"
              color="neutral"
              icon="i-tabler-trash"
              size="xs"
              :aria-label="uiText('uiDeleteNotification')"
              @click="source === 'local' ? history.clear(entry.id) : acknowledge([entry.id], true)"
            />
          </li>
        </ul>
        <UButton
          v-if="inbox.hasNextPage.value"
          variant="ghost"
          :loading="inbox.isFetchingNextPage.value"
          @click="inbox.fetchNextPage()"
          >{{ uiText('presentationShowMore') }}</UButton
        >
      </section>
    </template>
  </UPopover>
</template>
