<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import UTooltip from '@nuxt/ui/components/Tooltip.vue';
import { useLabels } from '@core/i18n/use-labels';

defineProps<{ busy?: boolean; formId?: string; submit?: boolean }>();
const emit = defineEmits<{ cancel: []; save: [] }>();
const { t } = useLabels();
</script>

<template>
  <span class="inline-edit-actions flex shrink-0 items-center self-center gap-1">
    <UTooltip :text="t('cancel')">
      <UButton
        type="button"
        color="neutral"
        variant="ghost"
        size="xs"
        class="bg-transparent hover:bg-error/10 hover:text-error"
        icon="i-tabler-x"
        :aria-label="t('cancel')"
        :disabled="busy"
        @click="emit('cancel')"
      />
    </UTooltip>
    <UTooltip :text="t('save')">
      <UButton
        :type="submit ? 'submit' : 'button'"
        :form="formId"
        color="neutral"
        variant="ghost"
        size="xs"
        class="bg-transparent hover:bg-success/10 hover:text-success"
        icon="i-tabler-check"
        :aria-label="t('save')"
        :loading="busy"
        @click="emit('save')"
      />
    </UTooltip>
  </span>
</template>
