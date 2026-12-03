<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu, { type DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import QuietButton from '@core/ui/QuietButton.vue';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '../contracts';
import { useRecordActions } from '../use-record-actions';
import { useRecordActionInvocation } from '../use-record-action-invocation';
import { useLabels } from '@core/i18n/use-labels';
import { resolveIconComponent } from '@core/ui/icon-catalogue';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();

const props = defineProps<{
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  extraItems?: DropdownMenuItem[];
}>();
const emit = defineEmits<{ removed: [] }>();
const cache = useQueryClient();
const labels = useLabels();
const actions = useRecordActions();
const invocation = useRecordActionInvocation(
  () => props.metadata.key,
  'record',
  () => [props.record.id],
);
const confirmation = ref(false);
const menuOpen = ref(false);
const menuActivated = computed<boolean>((before) => before || menuOpen.value);
const items = computed<DropdownMenuItem[][]>(() =>
  [
    props.extraItems ?? [],
    invocation.ordered.value.map((action) => ({
      label: action.label,
      icon: resolveIconComponent(action.icon),
      disabled: invocation.unavailable(action) || actions.busy.value,
      onSelect: () => invocation.invoke(action),
    })),
    props.record.deletedAt
      ? []
      : [
          ...(props.metadata.actions['delete']
            ? [
                {
                  label: translateUi('recordsDeleteRecord'),
                  icon: 'i-tabler-trash',
                  disabled: actions.busy.value || !!invocation.busy.value,
                  onSelect: () => {
                    confirmation.value = true;
                  },
                },
              ]
            : []),
        ],
  ].filter((group) => group.length),
);

async function confirm() {
  if (!confirmation.value) return;
  const cached = cache.getQueryData<RecordEnvelope>([
    'records',
    props.record.objectKey,
    'one',
    props.record.id,
  ]);
  const record = cached && cached.version > props.record.version ? cached : props.record;
  await actions.remove(record, props.metadata.modelRevision, () => {
    confirmation.value = false;
    emit('removed');
  });
}
</script>
<template>
  <span class="record-action-menu" @click.stop @pointerdown.stop @keydown.stop>
    <ErrorState
      v-if="invocation.query.error.value"
      :error="invocation.query.error.value"
      @retry="invocation.query.refetch()"
    />
    <QuietButton
      v-if="!menuActivated && (items.length || invocation.query.error.value)"
      size="sm"
      color="neutral"
      variant="link"
      icon="i-tabler-dots-vertical"
      :aria-label="uiText('recordsRecordActions')"
      aria-haspopup="menu"
      aria-expanded="false"
      @click="menuOpen = true"
      @keydown.down.prevent="menuOpen = true"
    />
    <UDropdownMenu
      v-else-if="items.length || invocation.query.error.value"
      v-model:open="menuOpen"
      :items="items"
      :content="{ align: 'end' }"
    >
      <UButton
        size="sm"
        color="neutral"
        variant="link"
        icon="i-tabler-dots-vertical"
        :aria-label="uiText('recordsRecordActions')"
        :loading="!!invocation.busy.value || actions.busy.value"
        :loading-icon="resolveIconComponent('loader-2')"
      />
      <template v-if="invocation.query.error.value" #content-bottom>
        <UButton size="sm" color="neutral" variant="ghost" @click="invocation.query.refetch()">{{
          uiText('recordsRetryLoadingActions')
        }}</UButton>
      </template>
    </UDropdownMenu>
    <ConfirmDialog
      v-model:open="confirmation"
      :title="
        metadata.persistence === 'physical'
          ? labels.t('trashConfirm')
          : uiText('recordsDeleteRecordLabel')
      "
      :description="metadata.persistence === 'physical' ? labels.t('trashRetention') : undefined"
      :busy="actions.busy.value"
      destructive
      @confirm="confirm"
    />
  </span>
</template>
<style scoped>
.record-action-menu {
  display: inline-flex;
  flex: none;
}
</style>
