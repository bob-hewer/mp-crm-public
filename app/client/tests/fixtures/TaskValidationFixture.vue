<script setup lang="ts">
import { provide, ref } from 'vue';
import UApp from '@nuxt/ui/components/App.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import CalendarScheduleFields from '@core/presentation/calendar/CalendarScheduleFields.vue';
import TaskRepeatControl from '@core/records/views/TaskRepeatControl.vue';
import TaskReminderControl from '@core/records/views/TaskReminderControl.vue';
import TaskDeadlineEditor from '@core/records/views/TaskDeadlineEditor.vue';
import TaskCardSchedule from '@core/records/views/TaskCardSchedule.vue';
import { RecordsApi } from '@core/records/records-api';
import { recordsPort } from '@core/runtime/ports';
import { ApiError } from '@core/http/errors';
import type { IHttpClient } from '@core/http/i-http-client';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import type { TaskRepeatRule } from '@core/records/task-repeat';
import type { TaskReminderState } from '@core/records/task-reminders';
import { useNotificationHistory } from '@core/shell/ui-state';
import { useLabels } from '@core/i18n/use-labels';
import { provideUiText } from '@core/i18n/ui-text';
import { field, object } from '../unit/fixtures';

const labels = useLabels();
provideUiText(labels.t, () => labels.locale.value);

const spec = {
  enabled: true,
  defaultView: 'week',
  startField: 'startAt',
  endField: 'endAt',
  durationField: 'duration',
  allDayField: 'allDay',
} as const;
const metadata = object([
  field('startAt', 'datetime'),
  field('endAt', 'datetime'),
  field('dueAt', 'datetime'),
  field('duration', 'duration'),
  field('allDay', 'boolean'),
  field('priority', 'enum', {
    config: {
      options: [
        { key: 'normal', label: 'Normal' },
        { key: 'high', label: 'High' },
      ],
    },
  }),
]);
metadata.key = 'Task';
metadata.ui.schedule = spec;
const task: RecordEnvelope = {
  objectKey: 'Task',
  id: '00000000-0000-4000-8000-000000000001',
  version: 1,
  createdAt: '2026-11-28T14:00:00Z',
  updatedAt: '2026-11-28T14:00:00Z',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
  values: {
    startAt: '2026-11-28T14:00:00Z',
    endAt: '2026-11-28T15:00:00Z',
    dueAt: '2026-11-28T16:00:00Z',
    duration: 3600,
    allDay: false,
    priority: 'normal',
  },
};
const calendar = ref(task);
const priority = ref(task);
const pendingPriority = ref(false);
const deadline = ref<string | null>('2026-03-08T06:30:00Z');
const reject = ref('');
const repeat = ref<{ rule: TaskRepeatRule | null; token: string | null; canConfigure: boolean }>({
  rule: null,
  token: null,
  canConfigure: true,
});
const reminders = ref<TaskReminderState>({
  revision: null,
  hasDeadline: true,
  rules: [{ kind: 'before_start', minutes: 5 }],
});
const notifications = useNotificationHistory();
notifications.clear();
function rejected(area: string) {
  if (reject.value !== area) return;
  reject.value = '';
  const reason = {
    Priority: ['priority', 'This priority requires an assignee.'],
    Schedule: ['endAt', 'The end time exceeds the current booking.'],
    Repeat: ['repeat', 'This repeat interval exceeds the configured limit.'],
    Reminder: ['reminders', 'This reminder falls outside the scheduling window.'],
  }[area]!;
  throw new ApiError(422, 'VALIDATION_FAILED', reason[1]!, undefined, {
    validationMessage: {
      key: 'recordFieldValidation',
      values: [reason[1]!],
      field: reason[0]!,
      row: null,
    },
  });
}
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path.endsWith('/repeat')) {
      if (options?.method === 'PUT') {
        rejected('Repeat');
        const body = options.body as { rule: TaskRepeatRule | null };
        repeat.value = { rule: body.rule, token: 'saved', canConfigure: true };
      }
      return decoder.parse(repeat.value);
    }
    if (path.endsWith('/reminders')) {
      if (options?.method === 'PUT') {
        rejected('Reminder');
        const body = options.body as { rules: TaskReminderState['rules'] };
        reminders.value = {
          ...reminders.value,
          rules: body.rules,
          revision: '00000000-0000-4000-8000-000000000002',
        };
      }
      return decoder.parse(reminders.value);
    }
    if (path === `/api/records/Task/${task.id}` && options?.method === 'PATCH') {
      const body = options.body as { values: RecordValues; expectedVersion: number };
      const isPriority = Object.hasOwn(body.values, 'priority');
      const current = isPriority ? priority : calendar;
      if (isPriority && reject.value === 'Priority') {
        await new Promise<void>((resolve) => {
          window.addEventListener('task-priority-reject', () => resolve(), { once: true });
          pendingPriority.value = true;
        });
        pendingPriority.value = false;
      }
      rejected(isPriority ? 'Priority' : 'Schedule');
      current.value = {
        ...current.value,
        version: body.expectedVersion + 1,
        values: { ...current.value.values, ...body.values },
      };
      return decoder.parse(current.value);
    }
    throw new Error(`Unexpected task fixture request: ${path}`);
  },
};
provide(recordsPort, new RecordsApi(http));
</script>

<template>
  <UApp>
    <main class="grid max-w-xl gap-6 p-6">
      <h1>Task field validation</h1>
      <div class="flex gap-2">
        <UButton
          v-for="area in ['Schedule', 'Repeat', 'Reminder', 'Priority']"
          :key="area"
          @click="reject = area"
          >Reject {{ area }}</UButton
        >
      </div>
      <section data-task-calendar class="grid gap-2">
        <CalendarScheduleFields
          :metadata="metadata"
          :spec="spec"
          :record="calendar"
          :disabled="false"
        />
      </section>
      <section data-task-priority-case>
        <TaskCardSchedule
          field-key="priority"
          :record="priority"
          :metadata="metadata"
          :disabled="false"
        />
      </section>
      <section data-task-repeat class="grid gap-2">
        <TaskRepeatControl
          :record="task"
          :model-revision="metadata.modelRevision"
          :disabled="false"
        />
      </section>
      <section data-task-reminders>
        <TaskReminderControl :record="task" :metadata="metadata" />
      </section>
      <section data-task-deadline>
        <TaskDeadlineEditor
          :field="metadata.fields[2]!"
          label="Deadline"
          :value="deadline"
          :disabled="false"
          @change="deadline = $event"
        />
      </section>
      <p data-task-neighbor>Following content</p>
      <TaskCardSchedule :record="calendar" :metadata="metadata" :disabled="false" />
      <output hidden data-saved-schedule>{{ JSON.stringify(calendar.values) }}</output>
      <output hidden data-saved-priority>{{ priority.values.priority }}</output>
      <output hidden data-pending-priority>{{ pendingPriority }}</output>
      <output hidden data-saved-repeat>{{ JSON.stringify(repeat.rule) }}</output>
      <output hidden data-saved-reminders>{{ JSON.stringify(reminders.rules) }}</output>
      <output hidden data-saved-deadline>{{ deadline }}</output>
      <output hidden data-task-notifications>{{ notifications.entries.length }}</output>
    </main>
  </UApp>
</template>
