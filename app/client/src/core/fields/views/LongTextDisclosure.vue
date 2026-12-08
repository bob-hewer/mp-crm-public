<script setup lang="ts">
import { computed, inject, nextTick, ref, useId, useTemplateRef } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UCollapsible from '@nuxt/ui/components/Collapsible.vue';
import { useUiText } from '@core/i18n/ui-text';
import { fieldPlacementContext } from '@core/layouts/field-placement-context';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import type { FieldSize } from '../field-theme';

const props = defineProps<{
  text: string;
  label: string;
  size?: FieldSize;
  heading?: boolean;
  editable?: boolean;
  invalid?: boolean;
}>();
const emit = defineEmits<{ expanded: [] }>();
const uiText = useUiText();
const placement = inject(fieldPlacementContext, undefined);
const preview = inject(collectionPreviewContext, undefined);
const compact = computed(
  () => !props.heading && !preview?.fixedHeight && placement?.value.height === 0.5,
);
const expanded = ref(!props.text);
const open = computed(() => expanded.value || Boolean(props.invalid));
const body = useTemplateRef('body');
const bodyId = useId();

async function toggle(next: boolean) {
  expanded.value = next;
  if (!next) return;
  await nextTick();
  // Reka updates the presence wrapper after opening. Focus after the panel is visible.
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  if (!open.value || !body.value) return;
  emit('expanded');
  if (props.editable)
    body.value.querySelector<HTMLTextAreaElement>('textarea:not([disabled])')?.focus();
}
</script>

<template>
  <UCollapsible
    v-if="compact"
    :open="open"
    :unmount-on-hide="false"
    class="w-full min-w-0"
    @update:open="toggle"
  >
    <UButton
      v-if="text || !open"
      type="button"
      color="neutral"
      variant="ghost"
      :size="size"
      :trailing-icon="open ? 'i-tabler-chevron-up' : 'i-tabler-chevron-down'"
      :aria-label="`${label}: ${uiText(open ? 'layoutsCloseExpandedField' : 'presentationShowMore')}`"
      :aria-controls="bodyId"
      class="w-full min-w-0 justify-between"
      data-inline-disclosure
    >
      <span class="min-w-0 truncate">{{
        open ? uiText('layoutsCloseExpandedField') : text || uiText('presentationShowMore')
      }}</span>
    </UButton>
    <template #content>
      <div :id="bodyId" ref="body"><slot /></div>
    </template>
  </UCollapsible>
  <slot v-else />
</template>
