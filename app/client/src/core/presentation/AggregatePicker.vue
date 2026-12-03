<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import ExpressionSourcePicker from '@core/ui/ExpressionSourcePicker.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { aggregateOperations, type AggregateChoice, type AggregateOperation } from './aggregate';
const uiText = useUiText();
defineProps<{ modelValue?: AggregateChoice; fields: { value: string; label: string }[] }>();
const emit = defineEmits<{ 'update:modelValue': [value: AggregateChoice | undefined] }>();
</script>
<template>
  <div class="flex flex-wrap gap-2">
    <USelect
      :model-value="modelValue?.operation ?? 'sum'"
      :items="aggregateOperations"
      :aria-label="uiText('presentationAggregate')"
      class="min-w-32 grow"
      @update:model-value="
        emit('update:modelValue', {
          operation: $event as AggregateOperation,
          field: modelValue?.field ?? '',
        })
      "
    />
    <ExpressionSourcePicker
      :model-value="modelValue?.field || undefined"
      :items="fields"
      :placeholder="uiText('importChooseField')"
      :aria-label="uiText('presentationAggregateField')"
      class="min-w-32 grow"
      @update:model-value="
        emit('update:modelValue', {
          operation: modelValue?.operation ?? 'sum',
          field: String($event),
        })
      "
    />
    <UButton
      color="neutral"
      variant="ghost"
      icon="i-tabler-x"
      :aria-label="uiText('presentationRemoveAggregate')"
      @click="emit('update:modelValue', undefined)"
    />
  </div>
</template>
