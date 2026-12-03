<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import type { CalendarView } from './calendar-state';
const uiText = useUiText();
const props = defineProps<{
  view: CalendarView;
  todayVisible: boolean;
  availableViews?: CalendarView[];
}>();
const emit = defineEmits<{
  navigate: [direction: 'prev' | 'next' | 'today'];
  view: [view: CalendarView];
}>();
const labels = useLabels();
const mobile = useMobileLayout();
const views = computed(() =>
  [
    { value: 'month', label: labels.t('month') },
    { value: 'week', label: labels.t('week') },
    { value: 'day', label: labels.t('day') },
    { value: 'list', label: labels.t('calendarSchedule') },
  ].filter(
    (item) =>
      (!mobile.value || item.value === 'day') &&
      (!props.availableViews || props.availableViews.some((view) => view === item.value)),
  ),
);
</script>
<template>
  <div class="flex items-center gap-2 mr-2 calendar-toolbar">
    <UButton
      size="sm"
      :color="todayVisible ? 'primary' : 'neutral'"
      :class="{ 'text-highlighted': !todayVisible }"
      variant="outline"
      @click="emit('navigate', 'today')"
      >{{ labels.t('today') }}</UButton
    >
    <div class="flex items-center">
      <UButton
        size="sm"
        variant="outline"
        icon="i-tabler-chevron-left"
        color="neutral"
        class="rounded-r-none text-highlighted"
        :aria-label="uiText('presentationPreviousPeriod')"
        @click="emit('navigate', 'prev')"
      />
      <USelect
        size="sm"
        :model-value="view"
        :items="views"
        variant="outline"
        :aria-label="uiText('presentationCalendarView')"
        class="rounded-none min-w-32 -mx-px"
        @update:model-value="emit('view', $event as CalendarView)"
      />
      <UButton
        size="sm"
        variant="outline"
        icon="i-tabler-chevron-right"
        color="neutral"
        class="rounded-l-none text-highlighted"
        :aria-label="uiText('presentationNextPeriod')"
        @click="emit('navigate', 'next')"
      />
    </div>
  </div>
</template>
