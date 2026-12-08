<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import UButton from '@nuxt/ui/components/Button.vue';
import { blocksCachedData } from '@core/http/errors';
import { createCommandKey } from '@core/http/idempotency-key';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { recordFieldValues } from '@core/layouts/record-layout';
import { computed, inject, provide, onBeforeUnmount, ref, watch, type Component } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { useObject, useLayout } from '../use-record-queries';
import { useCreationTitle } from '../use-creation-title';
import {
  layoutEditorPort,
  recordsPort,
  presentationsPort,
  recordCreationViewPort,
  relationsPort,
} from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import {
  creationChoices,
  creationDefaults,
  outsideTextFilter,
  violatesFiniteFilter,
} from '@core/filters/creation-context';
import { sameValue } from '../value-equality';
import { recordDetailRoute } from '@core/routing/routes';
import { routerKey } from 'vue-router';
import type { GeneratedDraft } from '../records-api';
import { expressionTags } from '@core/formulas/expression-template';
import type { ReminderRule } from '../task-reminders';
import type { Filter, RecordEnvelope, RecordValues } from '../contracts';
import { invalidateRecords } from '@core/query/invalidation';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { useNotifications } from '@core/ui/use-notifications';
import { userNotificationsPort } from '@core/ui/user-notifications-api';
import RecordForm from '@core/forms/RecordForm.vue';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import PipelineSelector from '@core/pipelines/PipelineSelector.vue';
import RecordCard from './RecordCard.vue';
import { recordCardKind } from '../record-detail-layout';
import {
  relatedDraftContext,
  useRelatedDrafts,
  type DraftChildTarget,
  type DraftRecordSnapshot,
  type StagedRecord,
} from '@core/forms/related-drafts';
import { recordOpeningView } from '../record-card-view';
import { untitledTitle } from '../use-creation-title';
const props = defineProps<{
  objectKey: string;
  actionsTarget?: string;
  card?: boolean;
  optionKey?: string;
  initialValues?: RecordValues;
  crmObject?: string;
  taskReminders?: ReminderRule[];
  taskPlacement?: { boardId?: string; stageId?: string; typeId: string };
  filters?: Filter[];
  confirmCreateDeparture?: boolean;
  discardOnCancel?: boolean;
  notifyOnLeave?: boolean;
  presentation?: 'full' | 'compact';
  related?: boolean;
  staging?: DraftChildTarget;
  formLayout?: Component;
}>();
const emit = defineEmits<{
  created: [record: RecordEnvelope];
  staged: [record: StagedRecord];
  cancel: [];
  dirty: [value: boolean];
  mode: [full: boolean];
}>();
import TaskCreationLayoutSettings from './TaskCreationLayoutSettings.vue';
import { taskCreationList } from '@core/layouts/task-field-scopes';
const uiText = useUiText();
const editor = inject(layoutEditorPort, undefined);
const metadata = useObject(() => props.objectKey);
const creation = inject(recordCreationViewPort, undefined);
const command = computed(() => metadata.data.value && creation?.command?.(metadata.data.value));
const descriptor = computed(() => {
  if (command.value) return command.value.descriptor;
  const descriptor = metadata.data.value;
  return descriptor
    ? {
        ...descriptor,
        fields: descriptor.fields.map((field) =>
          ['status', 'model', 'enteredAt', 'duration'].includes(
            String(field.config['pipelineRole']),
          )
            ? { ...field, hidden: true }
            : field,
        ),
      }
    : undefined;
});
const relations = inject(relationsPort, undefined);
const router = inject(routerKey, undefined);
const context = useQuery({
  queryKey: computed(() => [
    'records',
    props.objectKey,
    'filtered-creation',
    props.filters,
    descriptor.value?.modelRevision,
    descriptor.value?.policyRevision,
  ]),
  enabled: computed(() => !!descriptor.value && !!props.filters?.length),
  queryFn: ({ signal }) =>
    creationChoices(descriptor.value!, props.filters ?? [], relations, signal),
  staleTime: 0,
});
const choices = computed(() => (props.filters?.length ? (context.data.value ?? {}) : {}));
const titleNumber = useCreationTitle(() => descriptor.value);
const mobile = useMobileLayout();
const cardKind = computed(() =>
  props.card && !props.formLayout && !command.value
    ? recordCardKind(metadata.data.value)
    : undefined,
);
const projection = computed(() => (mobile.value ? 'mobile' : (props.presentation ?? 'compact')));
// The form owns its input, so keep it mounted while the current draft refreshes.
const shownDraftId = ref<string>();
const ready = computed(
  () =>
    !!descriptor.value &&
    !(props.filters?.length && context.isPending.value) &&
    (!needsLayout.value || !!layout.data.value) &&
    !(titleNumber.needed.value && titleNumber.isFetching.value) &&
    (!needsGeneratedDraft.value || (Boolean(generatedDraft.value) && !draftPending.value)),
);
const needsLayout = computed(
  () => !command.value && (!props.formLayout || props.objectKey === 'Task'),
);
const api = requireInjection(recordsPort);
const presentations = requireInjection(presentationsPort);
const cache = useQueryClient();
const busy = ref(false);
const favorites = inject(userNotificationsPort, undefined);
const favorite = ref(false);
// Lifetime is the open creation form. Retries reuse a key only for the same
// effective request, including destination, column and metadata revision.
let attempt: { signature: string; key: string } | undefined;
const draftRecordId = ref<string>(props.staging?.existing?.input.recordId ?? crypto.randomUUID());
const needsGeneratedDraft = computed(
  () =>
    descriptor.value?.fields.some(
      (field) =>
        field.type === 'uuid' ||
        field.type === 'auto_number' ||
        (field.type === 'expression' &&
          expressionTags
            .safeParse(field.config['tags'])
            .data?.some((tag) => tag.kind === 'number')),
    ) ?? false,
);
const generatedDraft = ref<GeneratedDraft>();
const draftPending = ref(false);
const draftError = ref<unknown>();
const blockingError = computed(
  () =>
    (metadata.error.value && (!metadata.data.value || blocksCachedData(metadata.error.value))
      ? metadata.error.value
      : undefined) ??
    (props.filters?.length ? context.error.value : undefined) ??
    (titleNumber.needed.value ? titleNumber.error.value : undefined) ??
    draftError.value ??
    (needsLayout.value &&
    layout.error.value &&
    (!layout.data.value || blocksCachedData(layout.error.value))
      ? layout.error.value
      : undefined),
);
const readyToSave = computed(() => ready.value && !blockingError.value);
type Reservation = { key: string; id: string; request: Promise<GeneratedDraft> };
let reservation: Reservation | undefined;
function discardReservation(item: Reservation) {
  void item.request
    .catch(() => undefined)
    .then(() => api.discardGeneratedDraft(item.key, item.id))
    .catch(() => undefined);
}
function releaseDraft() {
  const item = reservation;
  if (!item) return;
  reservation = undefined;
  // Reopening a staged child borrows the reservation already owned by its parent.
  if (!props.staging?.existing) discardReservation(item);
}
function prepareDraft() {
  const model = descriptor.value;
  draftError.value = undefined;
  if (!model || !needsGeneratedDraft.value) {
    draftPending.value = false;
    generatedDraft.value = undefined;
    return;
  }
  draftPending.value = true;
  const id = draftRecordId.value;
  const reserve = () => api.reserveGeneratedDraft(model.key, model.modelRevision, id);
  // Cleanup waits for the last refresh, which in turn waits for earlier writes.
  const previous = reservation?.id === id ? reservation.request : undefined;
  const item = {
    key: model.key,
    id,
    request: previous ? previous.then(reserve, reserve) : reserve(),
  };
  reservation = item;
  void item.request.then(
    (data) => {
      if (reservation !== item) return;
      draftPending.value = false;
      generatedDraft.value = data;
    },
    (error: unknown) => {
      if (reservation !== item) return;
      draftPending.value = false;
      draftError.value = error;
    },
  );
}
function resetIdentity() {
  releaseDraft();
  drafts.clear();
  attempt = undefined;
  generatedDraft.value = undefined;
  draftRecordId.value = crypto.randomUUID();
}
watch(() => props.objectKey, resetIdentity, { flush: 'sync' });
watch(
  [
    () => descriptor.value?.key,
    () => descriptor.value?.modelRevision,
    () => descriptor.value?.policyRevision,
    draftRecordId,
    needsGeneratedDraft,
  ],
  prepareDraft,
  { immediate: true },
);
onBeforeUnmount(() => releaseDraft());
const dirty = ref(false);
const pipelineId = ref<string>();
const pipelineValues = ref<Record<string, string>>({});
const pipelineManaged = computed(
  () =>
    !command.value &&
    metadata.data.value?.fields.some((field) => field.config['pipelineRole'] === 'model'),
);
const pipelinePending = computed(
  () => pipelineManaged.value && !Object.keys(pipelineValues.value).length,
);
const pipelineStageKey = computed(() => {
  const metadataValue = metadata.data.value;
  const status = metadataValue?.fields.find((field) => field.config['pipelineRole'] === 'status');
  const kanban = metadataValue?.ui.recordViews.kanban;
  return kanban?.enabled && status?.key === kanban.statusField ? props.optionKey : undefined;
});
const form = ref<InstanceType<typeof RecordForm>>();
const ChildOpeningHost = inject(recordOpeningView, undefined);
function snapshot(): DraftRecordSnapshot | undefined {
  const model = descriptor.value;
  if (!model || command.value || model.persistence !== 'physical') return;
  const values = form.value?.snapshotValues ?? {};
  const name = model.titleField && values[model.titleField];
  return {
    objectKey: model.key,
    recordId: draftRecordId.value,
    metadata: model,
    values,
    label:
      typeof name === 'string' && name.trim()
        ? name
        : (untitledTitle(titleNumber.data.value) ?? draftRecordId.value),
  };
}
const drafts = useRelatedDrafts(
  snapshot,
  () => form.value?.writableValues ?? {},
  () => props.staging,
);
provide(relatedDraftContext, drafts.context);
onBeforeUnmount(() => drafts.clear());
watch(
  [form, () => props.staging?.error],
  ([instance, error]) => {
    if (instance && error && !instance.reportError(error)) notices.error(error);
  },
  { flush: 'post' },
);
const leaving = useUnsavedChanges({
  dirty: () => dirty.value || props.confirmCreateDeparture === true,
  busy: () => busy.value,
  save: async () => {
    const values = form.value?.collect();
    return values ? save(values, props.notifyOnLeave === true) : false;
  },
});
defineExpose({ requestLeave: leaving.requestLeave, cancel });
async function cancel() {
  if (busy.value) return;
  if (props.card || props.discardOnCancel || (await leaving.requestLeave())) {
    if (props.staging) releaseDraft();
    else resetIdentity();
    changed(false);
    emit('cancel');
  }
}
const labels = useLabels();
const notices = useNotifications();
const preset = computed<RecordValues | undefined>(() => {
  const spec = metadata.data.value?.ui.recordViews.kanban;
  return {
    ...(['PlanningResource', 'Performer'].includes(props.objectKey) &&
    metadata.data.value?.fields.some((field) => field.key === 'allBookingUsers' && field.uiEditable)
      ? { allBookingUsers: !Object.hasOwn(props.initialValues ?? {}, 'bookingUsers') }
      : {}),
    ...(props.initialValues ?? {}),
    ...creationDefaults(choices.value),
    ...pipelineValues.value,
    ...(props.optionKey && spec?.enabled ? { [spec.statusField]: props.optionKey } : {}),
  };
});
const selectedTaskList = ref<{ template?: string }>();
watch(
  () => form.value?.taskList,
  (template) => {
    if (form.value) selectedTaskList.value = { template };
  },
);
const template = computed(() =>
  cardKind.value === 'task'
    ? selectedTaskList.value
      ? selectedTaskList.value.template
      : taskCreationList(preset.value?.lists, props.crmObject)
    : undefined,
);
const layout = useLayout(
  () => props.objectKey,
  () => (cardKind.value ? 'detail' : mobile.value ? 'mobile_create' : 'create'),
  () => Boolean(metadata.data.value) && needsLayout.value,
  template,
);
const layoutPending = computed(() => cardKind.value === 'task' && layout.isPlaceholderData.value);
watch(
  [readyToSave, draftRecordId],
  ([ready, id]) => {
    if (ready) shownDraftId.value = id;
  },
  { immediate: true },
);
function changed(value: boolean) {
  dirty.value = value;
  emit('dirty', value);
}
async function save(values: RecordValues, notify = true): Promise<boolean> {
  const descriptor = metadata.data.value;
  if (
    busy.value ||
    pipelinePending.value ||
    layoutPending.value ||
    !readyToSave.value ||
    !descriptor
  )
    return false;
  if (!command.value) values = { ...values, ...pipelineValues.value };
  if (props.objectKey === 'Task' && props.taskPlacement)
    values = { ...values, ...props.taskPlacement };
  busy.value = true;
  try {
    for (const [key, allowed] of Object.entries(choices.value)) {
      if (!allowed.some((option) => sameValue(option.value, values[key]))) {
        form.value?.reportIssues([{ field: key, text: labels.t('invalidOption') }]);
        return false;
      }
    }
    if (props.filters?.length && violatesFiniteFilter(descriptor, props.filters, values)) {
      form.value?.reportIssues([
        { field: null, text: labels.t('recordsTheSelectedValuesDoNotMeetThe') },
      ]);
      return false;
    }
    if (props.staging) {
      const current = snapshot();
      if (!current) return false;
      const item = reservation;
      reservation = undefined;
      emit('staged', {
        input: {
          fieldKey: props.staging.fieldKey,
          objectKey: descriptor.key,
          recordId: draftRecordId.value,
          modelRevision: descriptor.modelRevision,
          values,
        },
        snapshot: current,
        discard: item && (() => discardReservation(item)),
      });
      changed(false);
      return true;
    }
    const relatedDrafts = drafts.context.children();
    let record: RecordEnvelope;
    if (command.value) {
      record = await command.value.execute(values, labels.locale.value, draftRecordId.value);
    } else {
      const spec = metadata.data.value?.ui.recordViews.kanban;
      const option = props.optionKey && spec?.enabled ? props.optionKey : undefined;
      if (option && spec?.enabled && values[spec.statusField] !== option) {
        form.value?.reportIssues([{ field: spec.statusField, text: labels.t('invalidOption') }]);
        return false;
      }
      const signature = JSON.stringify(
        {
          objectKey: props.objectKey,
          modelRevision: descriptor.modelRevision,
          recordId: draftRecordId.value,
          option,
          crmObject: props.crmObject,
          taskReminders: props.taskReminders,
          relatedDrafts,
          values,
          timeZone: effectiveZone(labels.timeZone.value),
          titleLocale: labels.locale.value,
        },
        (_key: string, value: unknown) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
            : value,
      );
      if (attempt?.signature !== signature) attempt = { signature, key: createCommandKey() };
      if (typeof option === 'string') {
        record = await presentations.create(
          props.objectKey,
          descriptor.modelRevision,
          option,
          values,
          attempt.key,
          effectiveZone(labels.timeZone.value),
          labels.locale.value,
          draftRecordId.value,
          relatedDrafts.length ? relatedDrafts : undefined,
        );
      } else
        record = await api.create(
          props.objectKey,
          descriptor.modelRevision,
          values,
          attempt.key,
          effectiveZone(labels.timeZone.value),
          labels.locale.value,
          props.crmObject,
          props.taskReminders?.length ? props.taskReminders : undefined,
          draftRecordId.value,
          relatedDrafts.length ? relatedDrafts : undefined,
        );
    }
    if (
      props.filters?.length &&
      outsideTextFilter(
        props.filters,
        recordFieldValues(descriptor.fields, record, { ...values, ...record.values }),
      )
    )
      notices.createdOutsideFilter(() =>
        router?.push(recordDetailRoute(props.objectKey, record.id)),
      );
    drafts.clear(false);
    resetIdentity();
    if (favorite.value && favorites) {
      favorite.value = false;
      void favorites.favorite(record.objectKey, record.id, true).then(
        (state) => cache.setQueryData(['record-favorite', record.objectKey, record.id], state),
        (error: unknown) => notices.error(error),
      );
    }
    form.value?.reset();
    changed(false);
    void invalidateRecords(cache, { [record.objectKey]: [record.id] });
    if (notify) emit('created', record);
    return true;
  } catch (error) {
    if (!drafts.rejected(error) && !form.value?.reportError(error)) notices.error(error);
    return false;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <component
    :is="card ? RecordCard : 'div'"
    v-bind="
      card
        ? {
            showMode: !mobile,
            expanded: props.presentation === 'full',
            onMode: (full: boolean) => emit('mode', full),
            presentation: projection,
            kind: cardKind,
            closable: !mobile && !!command?.result?.value,
            back: mobile,
            onBack: cancel,
            closeLabel: uiText('recordsCancelCreation'),
            metadata: cardKind && readyToSave ? descriptor : undefined,
            draftValues: cardKind && readyToSave ? (form?.values ?? preset ?? {}) : undefined,
            controlsDisabled: busy || !form,
            commit: !command?.result?.value,
            saving: busy,
            saveDisabled:
              !form || form.scheduleInvalid || pipelinePending || layoutPending || !readyToSave,
            saveLabel: labels.t('save'),
            cancelLabel: labels.t('cancel'),
            favorite,
            'onUpdate:favorite': (value: boolean) => (favorite = value),
            onFields: form?.setHeaderValues,
            onInvalidSchedule: form?.setScheduleInvalid,
            onSave: () => form?.submit(),
            onCancel: cancel,
            onClose: cancel,
          }
        : {}
    "
  >
    <ErrorState
      v-if="blockingError"
      :error="blockingError"
      @retry="
        metadata.refetch();
        layout.refetch();
        titleNumber.refetch();
        if (draftError) prepareDraft();
        if (props.filters?.length) context.refetch();
      "
    />
    <LoadingState v-else-if="!ready || !descriptor" />
    <template v-if="descriptor && (readyToSave || shownDraftId === draftRecordId)">
      <Teleport
        v-if="readyToSave && !card && actionsTarget && !command?.result?.value"
        :to="actionsTarget"
        defer
      >
        <UButton
          icon="i-tabler-check"
          :aria-label="labels.t('save')"
          :loading="busy"
          :disabled="pipelinePending"
          @click="form?.submit()"
        />
      </Teleport>
      <ErrorState
        v-if="readyToSave && (metadata.error.value || (needsLayout && layout.error.value))"
        :error="metadata.error.value ?? layout.error.value"
        @retry="
          metadata.refetch();
          layout.refetch();
        "
      />
      <component
        v-if="command?.result?.value"
        :is="command.result.value.component"
        v-bind="command.result.value.props"
      />
      <RecordForm
        size="sm"
        v-else
        v-show="readyToSave"
        ref="form"
        :quiet="!formLayout"
        :dirty-save="false"
        :external-actions="card || Boolean(actionsTarget)"
        :card-kind="cardKind"
        :header-fields="!!cardKind"
        :explicit-save="card"
        :descriptor="descriptor"
        :draft-record-id="draftRecordId"
        :locked-relation="staging?.inverse"
        :generated-draft="generatedDraft"
        :draft-pending="!readyToSave"
        :form-layout="formLayout"
        :task-crm-object="crmObject"
        :task-board-id="taskPlacement?.boardId"
        :creation-number="titleNumber.data.value"
        :ordinary-fields="command?.ordinaryFields"
        :layout="command ? command.layout : layout.data.value"
        :preset="preset"
        :choices="choices"
        :busy="busy"
        :save-disabled="pipelinePending || layoutPending || !readyToSave"
        :presentation="projection"
        :variant="props.presentation === 'full' ? 'full' : 'standard'"
        @save="save"
        @cancel="cancel"
        @dirty="changed"
      >
        <template #main-footer>
          <PipelineSelector
            v-if="
              !command &&
              descriptor.fields.some((field) => field.config['pipelineRole'] === 'model')
            "
            :metadata="descriptor"
            :initial-stage-key="pipelineStageKey"
            v-model="pipelineId"
            :disabled="busy"
            @ready="pipelineValues = $event"
          />
        </template>
      </RecordForm>
      <TaskCreationLayoutSettings
        v-if="readyToSave && objectKey === 'Task' && editor?.editing?.()"
        :metadata="descriptor"
        :list="form ? form.taskList : taskCreationList(preset?.lists, crmObject)"
        :board="form?.taskBoard ?? taskPlacement?.boardId"
      />
      <UnsavedChangesDialog
        :open="leaving.open.value && !command?.result?.value"
        :busy="leaving.saving.value || busy"
        @save="leaving.saveAndLeave"
        @discard="leaving.discard"
        @cancel="leaving.cancel"
      />
    </template>
    <ChildOpeningHost
      v-if="drafts.active.value"
      :object-key="drafts.active.value.objectKey"
      :staging="drafts.active.value"
      :values="drafts.active.value.values"
      context="relation"
      related
      @staged="drafts.accept"
      @close="drafts.close()"
    />
  </component>
</template>
