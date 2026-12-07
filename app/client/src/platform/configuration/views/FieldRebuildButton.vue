<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UTooltip from '@nuxt/ui/components/Tooltip.vue';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import { fieldRebuildPort } from '@core/fields/rebuild-port';
import { JobSubmission } from '@core/http/job-submission';
const uiText = useUiText();
const props = defineProps<{
  objectKey: string;
  fieldKey: string;
  label: string;
  disabled?: boolean;
  fillGenerated?: boolean;
  recalculateExpression?: boolean;
  saveRequired?: boolean;
}>();
const api = requireInjection(fieldRebuildPort);
const notices = useNotifications();
const cache = useQueryClient();
let submission = new JobSubmission();
const open = ref(false);
const busy = ref(false);
const showSaveRequired = ref(false);
const immediate = computed(() => props.fillGenerated || props.recalculateExpression);
watch(
  () => props.saveRequired,
  () => (showSaveRequired.value = false),
);
async function start(runAutomations = false) {
  if (busy.value) return;
  if (immediate.value && props.saveRequired) {
    showSaveRequired.value = true;
    return;
  }
  busy.value = true;
  try {
    const command = { objectKey: props.objectKey, fieldKey: props.fieldKey };
    if (props.fillGenerated) await api.fillGenerated(submission.prepare(command));
    else await api.rebuild(submission.prepare({ ...command, runAutomations }));
    submission = new JobSubmission();
    open.value = false;
    await cache.invalidateQueries({ queryKey: ['operations'] });
    notices.success('jobQueued');
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <div class="space-y-1">
    <UTooltip
      :open="recalculateExpression && (showSaveRequired || undefined)"
      :disabled="!recalculateExpression || !saveRequired"
      :text="uiText('expressionSaveBeforeRecalculation')"
      :content="{ side: 'top', align: 'start' }"
      disable-hoverable-content
      :disable-closing-trigger="true"
      @update:open="showSaveRequired = $event"
    >
      <UButton
        color="neutral"
        variant="outline"
        icon="i-tabler-refresh"
        :disabled="disabled || busy"
        :aria-label="immediate ? undefined : uiText('settingsRecalculateValue1', label)"
        :title="immediate ? undefined : uiText('settingsRecalculateValue1ForAllRecords', label)"
        :loading="immediate && busy"
        @click="immediate ? start() : (open = true)"
      >
        {{
          uiText(
            fillGenerated
              ? 'fieldConfig_applyGeneratedToAll'
              : recalculateExpression
                ? 'expressionRecalculateAll'
                : 'settingsRecalculateField',
          )
        }}
      </UButton>
    </UTooltip>
    <p v-if="showSaveRequired && !recalculateExpression" role="status" class="text-sm text-muted">
      {{ uiText('fieldConfig_saveBeforeApplyingToAll') }}
    </p>
  </div>
  <UModal
    v-if="!immediate"
    v-model:open="open"
    :title="uiText('settingsRunAutomations')"
    :dismissible="!busy"
  >
    <template #body>
      <p>
        {{ uiText('settingsField') }}{{ label
        }}{{ uiText('settingsWillBeRecalculatedForAllActiveRecords') }}
      </p>
    </template>
    <template #footer>
      <UButton :loading="busy" :disabled="busy" @click="start(true)">{{ uiText('yes') }}</UButton>
      <UButton color="neutral" variant="outline" :disabled="busy" @click="start(false)">{{
        uiText('no')
      }}</UButton>
    </template>
  </UModal>
</template>
