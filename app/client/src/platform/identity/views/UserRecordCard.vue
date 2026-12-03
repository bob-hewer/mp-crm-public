<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { useUiText } from '@core/i18n/ui-text';

import { computed, provide, ref, shallowRef, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import RecordCard from '@core/records/views/RecordCard.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import { compileDraft, type DraftIssue } from '@core/forms/record-draft';
import RecordField from '@core/records/views/RecordField.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { recordUpdateCommand, type RecordUpdateCommand } from '@core/records/record-update-command';
import { useRecordActions } from '@core/records/use-record-actions';
import { recordTitle } from '@core/records/record-title';
import { imageTitle } from '@core/fields/image';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import { useSession } from '@core/auth/use-session';
import { requireInjection } from '@core/runtime/injection';
import { fieldsPort } from '@core/runtime/ports';
import { useNotifications } from '@core/ui/use-notifications';
import ErrorState from '@core/ui/ErrorState.vue';
import { useLabels } from '@core/i18n/use-labels';
import { identityPort } from '../ports';
import { systemForm } from '../application/system-form';
import { userCardLayout } from '../application/user-card-layout';
import { useIdentityInvalidation } from '../application/use-identity-invalidation';
import { useUserInvitation } from '../application/use-user-invitation';
import UserAccessControls from './UserAccessControls.vue';
import UserStatusField from './UserStatusField.vue';
import PasswordDialog from './PasswordDialog.vue';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  page?: boolean;
  back?: boolean;
  managed?: boolean;
  administration?: boolean;
}>();
const emit = defineEmits<{
  saved: [record: RecordEnvelope];
  mode: [full: boolean];
  back: [];
  close: [];
}>();
const mobile = useMobileLayout();
const presentation = computed(() =>
  mobile.value ? 'mobile' : props.managed && !props.page ? 'compact' : 'full',
);
const api = requireInjection(identityPort).identity;
const runtime = requireInjection(fieldsPort);
const notices = useNotifications();
const labels = useLabels();
const session = useSession();
const invalidate = useIdentityInvalidation();
const canEdit = computed(
  () =>
    session.user.value?.id === props.record.id || session.administrativeAccess('users', 'update'),
);
const canManage = computed(() =>
  Boolean(props.administration && session.administrativeAccess('users', 'update')),
);
const current = shallowRef(props.record);
watch(
  () => props.record,
  (record) => {
    if (record.id !== current.value.id || record.version >= current.value.version)
      current.value = record;
  },
);
const source = computed(() => {
  const descriptor = systemForm(props.metadata);
  return {
    ...descriptor,
    actions: { ...descriptor.actions, update: canEdit.value },
    fields: descriptor.fields.map((field) => ({
      ...field,
      ...(field.key === 'username'
        ? {
            editability: 'read_only' as const,
            writable: false,
          }
        : {}),
      uiEditable: canEdit.value && field.writable && field.key !== 'username',
      inlineEditable: canEdit.value && field.writable && field.key !== 'username',
    })),
  };
});
const command: RecordUpdateCommand = {
  objectKey: 'User',
  async update(record, values) {
    if (!canEdit.value) throw new LocalizedError('identityUserEditingUnavailable');
    return api.update('users', record.id, record.version, values, labels.locale.value);
  },
  committed(record) {
    current.value = record;
    emit('saved', record);
    void invalidate().catch(notices.error);
  },
};
provide(recordUpdateCommand, command);
const actions = useRecordActions(command);
const dirty = ref(false);
const scope = ref<InstanceType<typeof RecordDraftScope>>();
const issues = ref<DraftIssue[]>([]);
const busy = computed(() => actions.busy.value || scope.value?.busy === true);
const layout = computed(() => userCardLayout(source.value, canManage.value));
const title = computed(() => recordTitle(current.value, source.value.titleField));
provide(imageTitle, title);
const imageField = computed(() => source.value.fields.find((field) => field.type === 'image'));
const titleField = computed(() =>
  source.value.fields.find((field) => field.key === source.value.titleField),
);
const fields = computed(() =>
  source.value.fields.filter(
    (field) =>
      field.key !== source.value.titleField &&
      field.type !== 'image' &&
      field.key !== 'credentialVersion',
  ),
);
const password = ref(false);
const invitation = useUserInvitation(() => (canManage.value ? current.value : undefined));
const invitationStatus = computed(() => invitation.state.value?.status);
async function savePending() {
  const snapshot = scope.value?.snapshot();
  if (!snapshot || busy.value || !canEdit.value) return false;
  const compiled = compileDraft(
    source.value,
    snapshot.entries,
    { ...current.value.values, ...snapshot.original },
    runtime,
    labels.timeZone.value,
    labels.locale.value,
  );
  issues.value = compiled.issues;
  if (compiled.issues.length) return false;
  if (
    Object.keys(compiled.values).length &&
    !(await actions.update(current.value, compiled.values, source.value.modelRevision))
  )
    return false;
  scope.value?.reset();
  dirty.value = false;
  return true;
}
const unsaved = useUnsavedChanges({
  dirty: () => dirty.value,
  busy: () => busy.value,
  save: savePending,
});
defineExpose({ requestLeave: unsaved.requestLeave });
</script>
<template>
  <RecordCard
    class="user-record-card"
    :expanded="page"
    :show-mode="Boolean(managed) && !mobile"
    :closable="Boolean(managed)"
    :back="back"
    :presentation="presentation"
    @mode="emit('mode', $event)"
    @back="emit('back')"
    @close="emit('close')"
  >
    <template #actions>
      <UButton
        v-if="canEdit && actions.undoChanges.has(`User:${current.id}`)"
        color="neutral"
        variant="ghost"
        size="sm"
        icon="i-tabler-arrow-back-up"
        :aria-label="uiText('recordsUndoLastChange')"
        :disabled="busy"
        @click="actions.undo(current)"
      />
      <UButton
        v-if="canManage"
        color="neutral"
        variant="ghost"
        size="sm"
        icon="i-tabler-key"
        :aria-label="uiText('identityResetPassword')"
        :title="uiText('identityResetPassword')"
        :disabled="busy || invitationStatus !== 'activated'"
        @click="password = true"
      />
    </template>
    <RecordDraftScope
      ref="scope"
      :metadata="source"
      :record="current"
      @dirty="
        dirty = $event;
        issues = [];
      "
    >
      <ErrorState
        v-for="issue in issues"
        :key="`${issue.field}:${issue.code}`"
        :error="`${labels.field('User', issue.field)}: ${labels.t(issue.code)}`"
      />
      <LayoutRenderer
        :key="record.id"
        :fields="fields"
        :layout="layout"
        object-key="User"
        :presentation="presentation"
        :variant="managed && !page ? 'standard' : 'full'"
        :reveal-fields="issues.map((issue) => issue.field)"
      >
        <template #image
          ><RecordField
            v-if="imageField"
            :field="imageField"
            :metadata="source"
            :record="current"
            class="record-image-field"
        /></template>
        <template #title
          ><div class="record-workspace-heading">
            <RecordField
              v-if="titleField"
              heading
              :field="titleField"
              :metadata="source"
              :record="current"
            /></div
        ></template>
        <template #default="{ field }">
          <UserStatusField
            v-if="field.key === 'blockedAt'"
            :record="current"
            :editable="administration"
            @saved="command.committed?.($event)"
          />
          <RecordField
            v-else
            :field="field"
            :metadata="source"
            :record="current"
            :label="
              field.key === '$createdAt'
                ? uiText('identityRegistrationDate')
                : field.key === 'isSystemAdministrator'
                  ? uiText('importAdministrator')
                  : undefined
            "
          />
        </template>
        <template v-if="canManage" #section-user-access>
          <UserAccessControls
            @saved="command.committed?.($event)"
            :record="current"
            :invitation="invitation"
          />
        </template>
      </LayoutRenderer>
    </RecordDraftScope>
    <template #dialogs
      ><PasswordDialog v-model:open="password" :record="current" />
      <UnsavedChangesDialog
        :open="unsaved.open.value"
        :busy="unsaved.saving.value"
        @save="unsaved.saveAndLeave"
        @discard="unsaved.discard"
        @cancel="unsaved.cancel"
    /></template>
  </RecordCard>
</template>
