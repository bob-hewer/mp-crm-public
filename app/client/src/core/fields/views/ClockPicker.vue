<script setup lang="ts">
import { Time } from '@internationalized/date';
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';
const props = defineProps<{ hour?: number; minute?: number }>();
const emit = defineEmits<{ change: [value: Time] }>();
const { t } = useLabels();
</script>
<template>
  <div class="grid grid-cols-2 gap-1 p-1">
    <div
      v-for="part in ['hour', 'minute'] as const"
      :key="part"
      class="grid max-h-44 overflow-auto"
      role="group"
      :aria-label="t(part === 'hour' ? 'reminderHours' : 'taskReminderMin')"
    >
      <UButton
        v-for="(_, i) in part === 'hour' ? 24 : 60"
        :key="i"
        type="button"
        size="xs"
        class="justify-center"
        :variant="props[part] === i ? 'soft' : 'ghost'"
        :aria-pressed="props[part] === i"
        @click="
          emit(
            'change',
            new Time(part === 'hour' ? i : (hour ?? 0), part === 'minute' ? i : (minute ?? 0)),
          )
        "
        >{{ String(i).padStart(2, '0') }}</UButton
      >
    </div>
  </div>
</template>
