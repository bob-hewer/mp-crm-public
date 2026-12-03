<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { computed, ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import USwitch from '@nuxt/ui/components/Switch.vue';
import { useSession } from '@core/auth/use-session';
import { requireInjection } from '@core/runtime/injection';
import ErrorState from '@core/ui/ErrorState.vue';
import type { WorkflowRecord } from '../application/workflows-api';
import { workflowsPort } from '../ports';
const uiText = useUiText();
const props = defineProps<{
  workflow: Pick<WorkflowRecord, 'id' | 'revision' | 'active' | 'publishedVersionId'>;
  disabled?: boolean;
  label?: string;
}>();
const emit = defineEmits<{ updated: [WorkflowRecord]; pending: [boolean] }>();
const api = requireInjection(workflowsPort);
const cache = useQueryClient();
const session = useSession();
const pending = ref(false);
const error = ref<unknown>();
const allowed = computed(
  () =>
    session.administrativeAccess('automations', 'update') &&
    session.administrativeAccess('triggers', 'update'),
);
const disabled = computed(
  () => props.disabled || pending.value || !allowed.value || !props.workflow.publishedVersionId,
);
async function setActive(active: boolean) {
  if (disabled.value || props.workflow.active === active) return;
  pending.value = true;
  emit('pending', true);
  error.value = undefined;
  try {
    const updated = await api.setActive(props.workflow.id, props.workflow.revision, active);
    emit('updated', updated);
    cache.setQueryData<{ items: WorkflowRecord[] }>(['workflows'], (current) =>
      current
        ? { items: current.items.map((item) => (item.id === updated.id ? updated : item)) }
        : current,
    );
    cache.setQueryData(['workflow', updated.id], updated);
    await cache.invalidateQueries({ queryKey: ['record-actions'] });
  } catch (cause) {
    error.value = cause;
  } finally {
    pending.value = false;
    emit('pending', false);
  }
}
</script>

<template>
  <div class="workflow-activation" @click.stop>
    <USwitch
      :model-value="workflow.active"
      :disabled="disabled"
      :loading="pending"
      :label="workflow.active ? uiText('automationsActive') : uiText('automationsInactive')"
      :aria-label="label ?? uiText('automationsAutomationActivity')"
      :title="
        workflow.publishedVersionId ? undefined : uiText('automationsPublishTheAutomationFirst')
      "
      @update:model-value="setActive"
    />
    <ErrorState v-if="error" :error="error" />
  </div>
</template>
