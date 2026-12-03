<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import type { RecordEnvelope } from '@core/records/contracts';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import { useFieldEditing } from '@core/fields/use-field-editing';
import FieldEditingNotice from '@core/fields/FieldEditingNotice.vue';
import { useSession } from '@core/auth/use-session';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import { identityPort } from '../ports';
import { useIdentityInvalidation } from '../application/use-identity-invalidation';
const uiText = useUiText();

// Block/unblock is an IAM command, not an ordinary timestamp edit.
const props = defineProps<{ record: RecordEnvelope; editable?: boolean; compact?: boolean }>();
const emit = defineEmits<{ saved: [record: RecordEnvelope] }>();
const api = requireInjection(identityPort).identity;
const session = useSession();
const notices = useNotifications();
const invalidate = useIdentityInvalidation();
const busy = ref(false);
const open = ref(false);
const address = computed(() => ({
  objectKey: 'User',
  recordId: props.record.id,
  fieldKey: 'blockedAt',
}));
const coordination = useFieldEditing(
  () => address.value,
  () => {
    open.value = false;
  },
);
watch(open, (value) => {
  if (value) coordination.begin();
  else if (!busy.value) coordination.end();
});
const options = [
  {
    key: 'active',
    get label() {
      return translateUi('active');
    },
    color: '#16a34a',
  },
  {
    key: 'blocked',
    get label() {
      return translateUi('blocked');
    },
    color: '#dc2626',
  },
];
const status = computed(() => options[props.record.values['blockedAt'] === null ? 0 : 1]!);
const canEdit = computed(() => props.editable && session.administrativeAccess('users', 'update'));
async function change(values: string[]) {
  if (!canEdit.value || busy.value || !values[0] || values[0] === status.value.key) return;
  busy.value = true;
  try {
    coordination.begin();
    await coordination.service?.prepare(props.record, ['blockedAt']);
    coordination.service?.saving(props.record, ['blockedAt'], true);
    const record = await api.setBlocked(
      props.record.id,
      props.record.version,
      values[0] === 'blocked',
    );
    emit('saved', record);
    coordination.end();
    await invalidate();
    notices.success();
  } catch (error) {
    coordination.service?.failed(props.record, ['blockedAt'], error);
    notices.error(error);
  } finally {
    coordination.service?.saving(props.record, ['blockedAt'], false);
    busy.value = false;
  }
}
</script>
<template>
  <RecordFieldShell
    :address="address"
    :compact="compact"
    data-field-key="blockedAt"
    :class="{ 'record-field--interactive': canEdit }"
  >
    <div v-if="!compact" class="record-field-heading">
      <span class="text-sm font-medium">{{ uiText('automationsStatus') }}</span>
    </div>
    <FieldEditingNotice
      :participant="coordination.participant.value"
      :state="coordination.state.value"
      :message="coordination.message.value"
      @accept="coordination.end()"
    >
      <template #value="{ value }">
        <OptionPill
          :label="value === null ? uiText('active') : uiText('blocked')"
          :color="value === null ? '#16a34a' : '#dc2626'"
        />
      </template>
    </FieldEditingNotice>
    <div class="record-control" data-field-type="enum">
      <OptionPillMenu
        v-if="canEdit"
        v-model:open="open"
        :options="options"
        :values="[status.key]"
        :label="uiText('automationsStatus')"
        required
        :disabled="busy"
        @change="change"
      />
      <OptionPill v-else :label="status.label" :color="status.color" />
    </div>
  </RecordFieldShell>
</template>
