<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, nextTick, ref, shallowRef, useId, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { IdentityKind } from '../application/identity-api';
import { systemForm } from '../application/system-form';
import { userCardLayout } from '../application/user-card-layout';
import { useCreationTitle } from '@core/records/use-creation-title';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import { identityPort } from '../ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { useIdentityInvalidation } from '../application/use-identity-invalidation';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordSectionSummary from '@core/records/views/RecordSectionSummary.vue';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import BindingsEditor from './BindingsEditor.vue';
import RolePolicyEditor from './RolePolicyEditor.vue';
import PasswordDialog from './PasswordDialog.vue';
const uiText = useUiText();
const props = defineProps<{
  kind: IdentityKind;
  record?: RecordEnvelope;
  metadata: ObjectDescriptor;
}>();
const emit = defineEmits<{
  saved: [record?: RecordEnvelope];
  cancel: [];
  dirty: [value: boolean];
}>();
const api = requireInjection(identityPort).identity;
const labels = useLabels();
const notices = useNotifications();
const invalidate = useIdentityInvalidation();
const busy = ref(false);
const password = ref(false);
const current = shallowRef(props.record);
const draftRecordId = ref(props.record ? undefined : crypto.randomUUID());
watch(
  () => props.record,
  (record) => {
    if (
      !record ||
      !current.value ||
      record.id !== current.value.id ||
      record.version >= current.value.version
    )
      current.value = record;
    draftRecordId.value = record ? undefined : crypto.randomUUID();
  },
);
const sectionPrefix = useId();
const bindingsOpen = ref(false);
const bindingsVisited = ref(false);
const permissionsOpen = ref(false);
const permissionsVisited = ref(false);
const formDirty = ref(false);
const policyDirty = ref(false);
const dirty = computed(() => formDirty.value || policyDirty.value);
watch(dirty, (value) => emit('dirty', value), { immediate: true, flush: 'sync' });
const form = ref<InstanceType<typeof RecordForm>>();
const policy = ref<InstanceType<typeof RolePolicyEditor>>();
const working = computed(() => busy.value || policy.value?.busy === true);
const unsaved = useUnsavedChanges({
  dirty: () => dirty.value,
  busy: () => working.value,
  save: () => savePending(),
});
defineExpose({ requestLeave: unsaved.requestLeave });
const systemRole = computed(() => props.kind === 'roles' && !!current.value?.values['systemKey']);
const source = computed(() => {
  const descriptor = systemForm(props.metadata);
  const fields = descriptor.fields.filter((field) => field.key !== 'systemKey');
  if (!systemRole.value) return { ...descriptor, fields };
  const readonlySchema = {
    type: 'object' as const,
    properties: {},
    required: [],
    additionalProperties: false as const,
  };
  return {
    ...descriptor,
    fields: fields.map((field) => ({ ...field, writable: false, uiEditable: false })),
    valuesSchemas: { ...descriptor.valuesSchemas, create: readonlySchema, patch: readonlySchema },
  };
});
const titleNumber = useCreationTitle(
  () => source.value,
  () => !systemRole.value,
  () => current.value?.id,
);
async function savePending(values?: RecordValues) {
  if (systemRole.value || working.value) return false;
  const submitted = values ?? (formDirty.value || !current.value ? form.value?.collect() : {});
  if (submitted === undefined) return false;
  busy.value = true;
  try {
    if (policyDirty.value && !(await policy.value?.save())) return false;
    if (!current.value || Object.keys(submitted).length) {
      let saved: RecordEnvelope;
      if (current.value)
        saved = await api.update(
          props.kind,
          current.value.id,
          current.value.version,
          submitted,
          labels.locale.value,
        );
      else if (props.kind !== 'users')
        saved = await api.create(props.kind, submitted, draftRecordId.value);
      else throw new Error('User creation requires its credential command');
      current.value = saved;
      draftRecordId.value = undefined;
      await nextTick();
      form.value?.reset();
      formDirty.value = false;
      await invalidate();
    }
    notices.success();
    return true;
  } catch (error) {
    if (!form.value?.reportError(error)) notices.error(error);
    return false;
  } finally {
    busy.value = false;
  }
}
async function save(values: RecordValues) {
  if (await savePending(values)) emit('saved', current.value);
}
function discard() {
  if (unsaved.saving.value || working.value) return;
  form.value?.reset();
  policy.value?.reset();
  formDirty.value = false;
  policyDirty.value = false;
  unsaved.discard();
}
async function toggle() {
  if (!current.value || systemRole.value || working.value || !(await unsaved.requestLeave()))
    return;
  const record = current.value;
  if (!record) return;
  busy.value = true;
  try {
    if (props.kind === 'users')
      current.value = await api.setBlocked(
        record.id,
        record.version,
        record.values['blockedAt'] === null,
      );
    else
      current.value = await api.setDisabled(
        props.kind,
        record.id,
        record.version,
        record.values['disabled'] !== true,
      );
    await invalidate();
    notices.success();
    emit('saved', current.value);
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <div class="space-y-5">
    <p v-if="systemRole" class="text-sm text-muted">
      {{ uiText('identitySystemRolePermissionsUpdateAutomatically') }}
    </p>
    <div v-if="current && !systemRole" class="flex flex-wrap gap-2">
      <UButton
        color="neutral"
        variant="outline"
        :loading="busy"
        :disabled="working"
        @click="toggle"
        >{{
          labels.t(
            kind === 'users'
              ? current.values['blockedAt'] === null
                ? 'block'
                : 'unblock'
              : current.values['disabled'] === true
                ? 'enable'
                : 'disable',
          )
        }}</UButton
      ><UButton
        v-if="kind === 'users'"
        color="neutral"
        variant="outline"
        :disabled="working"
        @click="password = true"
        >{{ labels.t('resetPassword') }}</UButton
      >
    </div>
    <ErrorState
      v-if="!current && titleNumber.needed.value && titleNumber.error.value"
      :error="titleNumber.error.value"
      @retry="titleNumber.refetch()"
    />
    <LoadingState
      v-else-if="!current && titleNumber.needed.value && titleNumber.isFetching.value"
    />
    <RecordForm
      v-else
      ref="form"
      :descriptor="source"
      :draft-record-id="draftRecordId"
      :creation-number="titleNumber.data.value"
      :layout="kind === 'users' ? userCardLayout(source) : undefined"
      :original="current?.values"
      :record="current"
      :busy="working"
      :external-actions="systemRole"
      @save="save"
      @cancel="emit('cancel')"
      @dirty="formDirty = $event"
    />
    <UButton v-if="systemRole" color="neutral" variant="outline" @click="emit('cancel')">{{
      labels.t('cancel')
    }}</UButton>
    <section v-if="current && kind !== 'roles'" class="border-t border-default">
      <RecordSectionSummary
        :id="`${sectionPrefix}-bindings-heading`"
        :expanded="bindingsOpen"
        :aria-controls="`${sectionPrefix}-bindings`"
        data-card-section="identity-bindings"
        @click="
          bindingsVisited = true;
          bindingsOpen = !bindingsOpen;
        "
        >{{ labels.t('members') }} / {{ labels.t('roles') }}</RecordSectionSummary
      >
      <div
        v-if="bindingsVisited"
        v-show="bindingsOpen"
        :inert="busy"
        :id="`${sectionPrefix}-bindings`"
        role="region"
        :aria-labelledby="`${sectionPrefix}-bindings-heading`"
        class="grid gap-6"
      >
        <BindingsEditor
          v-if="kind === 'users'"
          :address="{ kind: 'users', id: current.id, relation: 'groups' }"
        />
        <BindingsEditor
          v-if="kind === 'groups'"
          :address="{ kind: 'groups', id: current.id, relation: 'members' }"
        /><BindingsEditor
          :address="{
            kind: kind === 'groups' ? 'groups' : 'users',
            id: current.id,
            relation: 'roles',
          }"
        />
      </div>
    </section>
    <section v-if="current && kind === 'roles'" class="border-t border-default">
      <RecordSectionSummary
        :id="`${sectionPrefix}-permissions-heading`"
        :expanded="permissionsOpen"
        :aria-controls="`${sectionPrefix}-permissions`"
        data-card-section="identity-permissions"
        @click="
          permissionsVisited = true;
          permissionsOpen = !permissionsOpen;
        "
        >{{ labels.t('permissions') }}</RecordSectionSummary
      >
      <div
        v-if="permissionsVisited"
        v-show="permissionsOpen"
        :inert="busy"
        :id="`${sectionPrefix}-permissions`"
        role="region"
        :aria-labelledby="`${sectionPrefix}-permissions-heading`"
      >
        <RolePolicyEditor
          ref="policy"
          :role-id="current.id"
          :readonly="systemRole"
          @dirty="policyDirty = $event"
        />
      </div>
    </section>
    <PasswordDialog v-if="current && kind === 'users'" v-model:open="password" :record="current" />
    <UnsavedChangesDialog
      :open="unsaved.open.value"
      :busy="unsaved.saving.value"
      @save="unsaved.saveAndLeave"
      @discard="discard"
      @cancel="unsaved.cancel"
    />
  </div>
</template>
