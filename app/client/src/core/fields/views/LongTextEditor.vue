<script setup lang="ts">
import FieldSegments from '@core/ui/FieldSegments.vue';
import FieldTextarea from '../FieldTextarea.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import type { ControlProps } from './control-props';
import { computed, inject, useTemplateRef } from 'vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import TextSuggestionsMenu from './TextSuggestionsMenu.vue';
import LongTextDisclosure from './LongTextDisclosure.vue';
import { fieldFocusClasses } from '../field-theme';
defineOptions({ ownsFieldSegments: true });
const props = defineProps<ControlProps>();
const preview = inject(collectionPreviewContext, undefined);
const textarea = useTemplateRef('textarea');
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
  <div class="field-control-stack grid min-w-0 gap-1" :class="{ 'w-fit max-w-full': heading }">
    <LongTextDisclosure
      :text="String(input)"
      :label="label ?? field.key"
      :size="size"
      :heading="heading"
      :editable="!disabled && !readOnly && variant !== 'none'"
      :invalid="invalid"
      @expanded="textarea?.autoResize()"
    >
      <FieldSegments :ungrouped="!$slots.fx" :size="size" :invalid="invalid">
        <FieldTextarea
          ref="textarea"
          :size="size"
          :variant="controls.variant('input')"
          :color="invalid ? 'error' : undefined"
          :highlight="invalid || controls.isActive('input')"
          :autoresize="heading || Boolean($slots.fx) || (quiet && !preview?.fixedHeight?.value)"
          :id="id"
          :aria-label="label ?? field.key"
          :placeholder="heading && controls.isActive('input') ? undefined : placeholder"
          :aria-required="field.required"
          :model-value="String(input)"
          :disabled="disabled"
          :aria-invalid="invalid || undefined"
          :aria-describedby="describedBy"
          :class="heading ? 'w-fit max-w-full' : 'w-full'"
          :data-quiet="quiet ? 'true' : undefined"
          :ui="{
            base: [
              heading ? 'record-heading-input text-xl font-semibold' : '',
              variant === 'none' ? fieldFocusClasses.dormant : '',
              fieldFocusClasses.input,
            ].join(' '),
          }"
          :maxrows="heading ? 2 : undefined"
          :rows="heading || quiet || $slots.fx ? 1 : 4"
          @update:model-value="emit('change', String($event))"
          @focus="controls.focus('input')"
          @blur="controls.blur('input', $event)"
          ><template #trailing
            ><slot v-if="!controls.isActive('input')" name="trailing" />
            <ClearValueButton
              v-else-if="!field.required && input !== ''"
              data-control-action="input"
              :disabled="disabled"
              @blur="controls.blur('input', $event)"
              @clear="emit('change', '')"
            /> </template
        ></FieldTextarea>
        <template v-if="$slots.fx" #fx><slot name="fx" /></template>
      </FieldSegments>
      <TextSuggestionsMenu v-if="suggestions" v-bind="props" @change="emit('change', $event)" />
    </LongTextDisclosure>
  </div>
</template>
