import { defineStore } from 'pinia';
import { ref, shallowRef } from 'vue';
import type { ErrorPresentation } from '@core/http/errors';
import { readNotificationJournal, writeNotificationJournal } from '@core/ui/notification-journal';
import { formatDiagnosticValidation, notificationLabel } from '@core/ui/notification-diagnostics';
import { createTaskDragState } from '@core/records/task-drag';

export const useTaskDrag = defineStore('task-drag', createTaskDragState);
/** Ephemeral UI only. Server session, records and preferences belong to Query. */
export const useShellUi = defineStore('shell-ui', () => {
  const mobileMenu = ref(false);
  const layoutEditorMode = ref(false);
  const chatOpen = ref(false);
  const panelHost = shallowRef<HTMLElement>();
  const panelFull = ref(false);
  const panelWidth = ref<number>();
  function closeMenu() {
    mobileMenu.value = false;
  }
  return { mobileMenu, closeMenu, chatOpen, panelHost, panelFull, panelWidth, layoutEditorMode };
});

export interface NotificationEntry extends ErrorPresentation {
  id: string;
  timestamp: string;
  diagnostics: string;
  correlationId?: string;
  occurrenceKey?: string;
  repeats: number;
  read: boolean;
  success?: boolean;
  restored?: boolean;
  action?: { label: string; execute: () => unknown };
  retry?: () => unknown;
  retryAvailable?: () => boolean;
}

/** Bounded history; only allowlisted diagnostics survive reload within this tab. */
export const useNotificationHistory = defineStore('notifications', () => {
  const entries = shallowRef<NotificationEntry[]>(
    readNotificationJournal().map(({ diagnostic, repeats }) => ({
      id: crypto.randomUUID(),
      humanCode: diagnostic.code,
      httpStatus: diagnostic.httpStatus || undefined,
      title: notificationLabel(diagnostic.code, 'title'),
      description:
        diagnostic.validationMessages?.map(formatDiagnosticValidation).join('\n') ||
        notificationLabel(diagnostic.code, 'description'),
      severity: 'error',
      timestamp: diagnostic.timestamp,
      diagnostics: JSON.stringify(diagnostic, null, 2),
      repeats,
      read: true,
      restored: true,
    })),
  );
  const limit = 100;
  const objects = new WeakMap<object, string>();

  function add(
    entry: Omit<NotificationEntry, 'id' | 'repeats' | 'read'>,
    source?: object,
  ): NotificationEntry {
    const known = source ? objects.get(source) : undefined;
    const previous = entries.value.find(
      (item) =>
        item.id === known ||
        (entry.occurrenceKey !== undefined && item.occurrenceKey === entry.occurrenceKey),
    );
    if (previous) {
      const updated = { ...previous, repeats: previous.repeats + 1, read: false };
      entries.value = entries.value.map((item) => (item.id === previous.id ? updated : item));
      writeNotificationJournal(entries.value);
      return updated;
    }
    const created: NotificationEntry = {
      ...entry,
      id: crypto.randomUUID(),
      repeats: 1,
      read: false,
    };
    if (source) objects.set(source, created.id);
    entries.value = [created, ...entries.value].slice(0, limit);
    writeNotificationJournal(entries.value);
    return created;
  }
  function markRead(id?: string) {
    entries.value = entries.value.map((item) =>
      item.read || (id && item.id !== id) ? item : { ...item, read: true },
    );
  }
  function clear(id?: string) {
    entries.value = id ? entries.value.filter((item) => item.id !== id) : [];
    writeNotificationJournal(entries.value);
  }
  return { entries, add, markRead, clear };
});
