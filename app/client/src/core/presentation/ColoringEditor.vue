<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import ColorPicker from '@core/ui/ColorPicker.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { Filter } from '@core/records/contracts';
import { useLabels } from '@core/i18n/use-labels';
const uiText = useUiText();
export type Coloring =
  | { mode: 'field'; field: string }
  | { mode: 'conditions'; rules: { color: string; filters: Filter[] }[] };
const props = defineProps<{
  metadata: ObjectDescriptor;
  modelValue?: Coloring;
  mode: 'field' | 'conditions';
}>();
const emit = defineEmits<{ 'update:modelValue': [value: Coloring | undefined] }>();
const labels = useLabels();
const rules = computed(() =>
  props.modelValue?.mode === 'conditions' ? props.modelValue.rules : [],
);
function rule(index: number, patch: Partial<{ color: string; filters: Filter[] }>) {
  emit('update:modelValue', {
    mode: 'conditions',
    rules: rules.value.map((item, i) => (i === index ? { ...item, ...patch } : item)),
  });
}
function add() {
  emit('update:modelValue', {
    mode: 'conditions',
    rules: [...rules.value, { color: '#2563eb', filters: [] }],
  });
}
</script>
<template>
  <div class="space-y-3">
    <USelect
      v-if="mode === 'field'"
      :model-value="modelValue?.mode === 'field' ? modelValue.field : undefined"
      :items="
        metadata.fields
          .filter((field) => field.type === 'enum')
          .map((field) => ({ value: field.key, label: labels.field(metadata.key, field.key) }))
      "
      :placeholder="uiText('presentationColorField')"
      class="w-full"
      @update:model-value="emit('update:modelValue', { mode: 'field', field: String($event) })"
    />
    <template v-else>
      <p class="text-sm text-muted">{{ uiText('presentationUpTo16ColorsTheFirstMatching') }}</p>
      <div
        v-for="(item, index) in rules"
        :key="index"
        class="flex items-center gap-3 rounded-md border border-default p-3"
      >
        <span class="text-xs text-muted">{{ index + 1 }}</span>
        <ColorPicker
          :model-value="item.color"
          @update:model-value="rule(index, { color: $event })"
        />
        <FilterBuilder
          :metadata="metadata"
          :model-value="item.filters"
          @update:model-value="rule(index, { filters: $event })"
        />
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-tabler-x"
          :aria-label="uiText('presentationRemoveColor')"
          class="ml-auto"
          @click="
            emit('update:modelValue', {
              mode: 'conditions',
              rules: rules.filter((_, i) => i !== index),
            })
          "
        />
      </div>
      <UButton
        color="neutral"
        variant="outline"
        icon="i-tabler-plus"
        :disabled="rules.length >= 16"
        @click="add"
        >{{ uiText('presentationAddColor') }}</UButton
      >
    </template>
    <UButton color="neutral" variant="ghost" @click="emit('update:modelValue', undefined)">{{
      uiText('presentationNoColoring')
    }}</UButton>
  </div>
</template>
