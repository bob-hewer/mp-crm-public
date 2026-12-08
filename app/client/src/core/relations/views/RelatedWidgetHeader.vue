<script setup lang="ts">
import { computed, inject } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { relatedSectionToolbar } from '@core/layouts/field-placement-context';
import { relationWidgetTitleHidden, type LayoutWidget } from '@core/layouts/widget-contracts';
import { useUiText } from '@core/i18n/ui-text';

const props = defineProps<{ widget: LayoutWidget; fieldLabel: string }>();
const emit = defineEmits<{ expand: [] }>();
const uiText = useUiText();
const sectionToolbar = inject(relatedSectionToolbar, undefined);
const target = computed(() => sectionToolbar?.(props.widget));
</script>

<template>
  <Teleport :to="target ?? 'body'" :disabled="!target">
    <header class="related-view-widget__tools flex items-center justify-end gap-1">
      <span
        v-if="!relationWidgetTitleHidden(widget)"
        class="min-w-0 flex-1 truncate text-sm font-medium"
        data-related-field-title
        >{{ widget.title || fieldLabel }}</span
      >
      <slot />
      <UButton
        size="sm"
        icon="i-tabler-arrows-maximize"
        color="neutral"
        variant="ghost"
        :aria-label="uiText('relationsExpandValue1', fieldLabel)"
        @click="emit('expand')"
      />
    </header>
  </Teleport>
</template>
