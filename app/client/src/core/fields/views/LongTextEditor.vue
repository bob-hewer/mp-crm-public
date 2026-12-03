<script setup lang="ts">
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import type { ControlProps } from './control-props';
import { computed, inject } from 'vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import TextSuggestionsMenu from './TextSuggestionsMenu.vue';
const props = defineProps<ControlProps>();
const preview = inject(collectionPreviewContext, undefined);
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const emit = defineEmits<{
  change: [value: string | boolean];
}>();
const suggestions = computed(
  () =>
    Boolean(props.field.config['optionSource']) ||
    (Array.isArray(props.field.config['options']) && props.field.config['options'].length > 0),
);
</script>
<template>
  <div class="field-control-stack grid min-w-0 gap-1">
    <UTextarea
      size="md"
      :variant="controls.variant('input')"
      :autoresize="quiet && !preview?.fixedHeight?.value"
      :id="id"
      :aria-label="label ?? field.key"
      :placeholder="controls.isActive('input') ? undefined : placeholder"
      :aria-required="field.required"
      :model-value="String(input)"
      :disabled="disabled"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      class="field-input-control field-textarea-control"
      :data-quiet="quiet ? 'true' : undefined"
      :class="{ 'record-heading-editor': heading }"
      :maxrows="heading ? 2 : undefined"
      :rows="quiet ? 1 : 4"
      @update:model-value="emit('change', String($event))"
      @focus="controls.focus('input')"
      @blur="controls.blur('input', $event)"
      ><template #trailing
        ><slot v-if="!controls.isActive('input')" name="trailing" />
        <ClearValueButton
          v-else
          data-control-action="input"
          :disabled="disabled"
          @blur="controls.blur('input', $event)"
          @clear="emit('change', '')"
        /> </template
    ></UTextarea>
    <TextSuggestionsMenu v-if="suggestions" v-bind="props" @change="emit('change', $event)" />
  </div>
</template>
