<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, onScopeDispose, ref, watch } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import { sessionKey, type Session } from '@core/auth/contracts';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import HumanCollectionInput from './HumanCollectionInput.vue';
import HumanFieldInput from './HumanFieldInput.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import { requireInjection } from '@core/runtime/injection';
import { ApiError } from '@core/http/errors';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { humanTasksPort } from '../ports';
import { humanText } from '../application/human-field';
import {
  defaultApprovalChoices,
  type HumanField,
  type HumanReply,
} from '../application/human-tasks-api';
const uiText = useUiText();
import type { ConfirmedForm, OpeningForm } from '../application/record-actions-api';
const props = defineProps<{ task: ConfirmedForm | OpeningForm; open: boolean }>();
const emit = defineEmits<{ 'update:open': [boolean]; completed: [] }>();
const api = requireInjection(humanTasksPort);
const { t } = useLabels();
const notices = useNotifications();
const values = ref<HumanReply>({});
const comment = ref('');
const invalid = ref<Record<string, boolean>>({});
const busy = ref(false);
const submitted = ref(false);
const responseError = ref<string>();
const columns = computed(() =>
  Math.max(1, ...props.task.spec.fields.map((f) => f.columns?.length ?? 1)),
);
const modalWidths: Record<number, string> = {
  2: 'max-w-[704px]',
  3: 'max-w-[1024px]',
  4: 'max-w-[1344px]',
};
function missing(field: HumanField, value: unknown = values.value[field.key]): boolean {
  if (field.kind === 'collection' && Array.isArray(value)) {
    return (
      (!value.length && field.required) ||
      value.some((row) => field.columns?.some((col) => missing(col, row[col.key] ?? null)))
    );
  }
  return (
    field.required &&
    (value == null ||
      (value === '' && ['text', 'short_text', 'long_text', 'choice'].includes(field.kind)) ||
      (field.kind === 'relation_many' && Array.isArray(value) && !value.length))
  );
}
function reportResponseError(error: unknown) {
  if (error instanceof ApiError && error.status === 422)
    responseError.value = publicErrorDescription(error);
  else notices.error(error);
}
const cache = useQueryClient();
let active = true;
let generation = 0;
const actor = () => {
  const session = cache.getQueryData<Session>(sessionKey);
  return session?.authenticated ? session.user.id : undefined;
};
const initialActor = actor();
const initialQuery = cache.getQueryCache().find({ queryKey: sessionKey, exact: true });
const leaving = useUnsavedChanges({
  dirty: () =>
    active &&
    (Object.keys(values.value).length > 0 ||
      comment.value.length > 0 ||
      Object.values(invalid.value).some(Boolean)),
  busy: () => active && busy.value,
  // A departure must never choose an approval/rejection on the user's behalf.
  save: async () => false,
});
async function requestClose(open: boolean) {
  if (!open && (await leaving.requestLeave())) emit('update:open', false);
}
defineExpose({ requestLeave: leaving.requestLeave });
const unsubscribe = cache.getQueryCache().subscribe((event) => {
  if (event.query.queryKey[0] !== sessionKey[0]) return;
  if (
    actor() !== initialActor ||
    cache.getQueryCache().find({ queryKey: sessionKey, exact: true }) !== initialQuery
  ) {
    active = false;
    generation++;
    values.value = {};
    comment.value = '';
    invalid.value = {};
    leaving.cancel();
    emit('update:open', false);
  }
});
onScopeDispose(() => {
  active = false;
  generation++;
  unsubscribe();
});
function pendingField(field: HumanField): boolean {
  return (
    !props.task.runRevision &&
    (field.key.startsWith('_pending_') ||
      !!field.columns?.some((column) => column.key.startsWith('_pending_')))
  );
}
function fieldShape(field: HumanField): string {
  return JSON.stringify([
    field.key,
    field.kind,
    field.config,
    field.required,
    field.options,
    field.allowedObjects,
    field.columns?.map((column) => fieldShape(column)),
  ]);
}
watch(
  () => props.task,
  (next, previous) => {
    if (previous?.id === next.id && previous.runRevision === next.runRevision) return;
    if (previous && !previous.runRevision && next.runRevision && next.openingId === previous.id) {
      const editable = new Set(previous.spec.fields.map(fieldShape));
      const keep = new Set(
        next.spec.fields.filter((f) => editable.has(fieldShape(f))).map((f) => f.key),
      );
      values.value = Object.fromEntries(
        Object.entries(values.value).filter(([key]) => keep.has(key)),
      );
      invalid.value = Object.fromEntries(
        Object.entries(invalid.value).filter(([key]) => keep.has(key)),
      );
      return;
    }
    generation++;
    submitted.value = false;
    responseError.value = undefined;
    values.value = {};
    invalid.value = {};
    comment.value = '';
  },
  { immediate: true },
);
async function submit(approved?: boolean) {
  if (
    !props.task.runRevision ||
    !active ||
    busy.value ||
    Object.values(invalid.value).some(Boolean)
  )
    return;
  const submission = generation;
  submitted.value = true;
  responseError.value = undefined;
  if (props.task.spec.fields.some((field) => missing(field))) return;
  const reply: HumanReply = { ...values.value };
  if (props.task.kind === 'approval') {
    if (approved === undefined) return;
    reply['approved'] = approved;
    reply['comment'] = comment.value;
  }
  busy.value = true;
  try {
    await api.resolve(props.task.id, reply, props.task.runRevision);
    if (!active || submission !== generation) return;
    values.value = {};
    comment.value = '';
    invalid.value = {};
    emit('completed');
    emit('update:open', false);
    notices.success();
  } catch (error) {
    if (active && submission === generation) reportResponseError(error);
  } finally {
    if (active && submission === generation) busy.value = false;
  }
}
</script>
<template>
  <UModal
    :ui="{ content: modalWidths[columns] }"
    :open="open"
    :transition="task.spec.delivery !== 'inline'"
    :title="humanText(task.spec.title, task.spec.titleKey, t)"
    :dismissible="!busy"
    @update:open="requestClose"
  >
    <template #body>
      <p v-if="task.spec.description" class="mb-5 whitespace-pre-wrap text-sm text-muted">
        {{ task.spec.description }}
      </p>
      <form class="space-y-4" @submit.prevent="submit()">
        <component
          :is="field.kind === 'collection' ? HumanCollectionInput : HumanFieldInput"
          v-for="field in task.spec.fields"
          :key="fieldShape(field)"
          :field="field"
          :model-value="values[field.key]"
          :disabled="busy || pendingField(field)"
          :required-error="submitted && missing(field)"
          @update:model-value="values[field.key] = $event"
          @invalid="invalid[field.key] = $event"
        />
        <p v-if="responseError" class="text-sm text-error" role="alert">{{ responseError }}</p>
        <template v-if="task.kind === 'form'">
          <UButton
            type="submit"
            :loading="busy"
            :disabled="!task.runRevision || Object.values(invalid).some(Boolean)"
            >{{ t('submitResponse') }}</UButton
          >
        </template>
        <template v-else>
          <UFormField class="block space-y-1 text-sm" :label="t('comment')">
            <UTextarea
              v-model="comment"
              maxlength="4000"
              :disabled="busy"
              :rows="3"
              class="w-full"
            />
          </UFormField>
          <div class="flex flex-wrap justify-end gap-2">
            <UButton
              v-for="choice in task.spec.approvalChoices?.length
                ? task.spec.approvalChoices
                : defaultApprovalChoices"
              :key="String(choice.approved)"
              type="button"
              :color="choice.approved ? 'success' : 'error'"
              :variant="choice.approved ? 'solid' : 'outline'"
              :loading="busy"
              :disabled="busy || Object.values(invalid).some(Boolean)"
              @click="submit(choice.approved)"
              >{{ choice.label || t(choice.approved ? 'approve' : 'reject') }}</UButton
            >
          </div>
        </template>
      </form>
    </template>
  </UModal>
  <UModal
    :open="leaving.open.value"
    :title="uiText('automationsDiscardUnsavedResponse')"
    @update:open="!$event && leaving.cancel()"
  >
    <template #body>{{ uiText('automationsYourResponseHasNotBeenSubmittedLeaving') }}</template>
    <template #footer>
      <div class="ml-auto flex gap-2">
        <UButton color="neutral" variant="outline" @click="leaving.cancel()">{{
          uiText('automationsStay')
        }}</UButton>
        <UButton color="error" @click="leaving.discard()">{{
          uiText('automationsDiscardResponse')
        }}</UButton>
      </div>
    </template>
  </UModal>
</template>
