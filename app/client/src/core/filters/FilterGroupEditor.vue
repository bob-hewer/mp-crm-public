<script setup lang="ts" generic="TBinding = never">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { initialFilterOperator } from './filter-draft';
import { computed } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import type { ConditionMetadata, ConditionSourceField } from './condition-types';
import type { FilterTreeDraft } from './filter-tree';
import type { FilterValueSlot } from './filter-draft';
import type { VNodeChild } from 'vue';
import FilterConditionEditor from './FilterConditionEditor.vue';
const uiText = useUiText();
const props = defineProps<{
  metadata: ConditionMetadata;
  depth: number;
  sourceFields?: ConditionSourceField[];
}>();
const group = defineModel<FilterTreeDraft<TBinding>>({ required: true });
defineSlots<{ value?: (props: FilterValueSlot<TBinding>) => VNodeChild }>();
const first = computed(() => props.metadata.fields.find((field) => field.filterOperators.length));
const logic = computed(() =>
  (props.metadata.filterCapabilities?.logicalOperators ?? ['and', 'or']).map((value) => ({
    value,
    label: value === 'and' ? translateUi('filterAll') : translateUi('filtersORAnyCondition'),
  })),
);
const canGroup = computed(() => props.depth < (props.metadata.filterCapabilities?.maxDepth ?? 3));
function add() {
  const field = first.value;
  if (field)
    group.value.children.push({
      id: crypto.randomUUID(),
      field: field.key,
      op: initialFilterOperator(field.filterOperators),
      input: field.resultType === 'boolean' ? false : '',
    });
}
function block(logic: 'and' | 'or') {
  group.value.children.push({ id: crypto.randomUUID(), logic, children: [] });
}
</script>
<template>
  <section class="grid gap-3 rounded-md border border-default p-3">
    <USelect v-if="logic.length > 1" v-model="group.logic" :items="logic" class="w-full" />
    <div
      v-for="(child, index) in group.children"
      :key="child.id"
      class="flex min-w-0 items-start gap-2"
    >
      <FilterGroupEditor
        v-if="'logic' in child"
        :model-value="child"
        :metadata="metadata"
        :source-fields="sourceFields"
        :depth="depth + 1"
        class="min-w-0 grow"
        @update:model-value="group.children[index] = $event"
      >
        <template v-if="$slots.value" #value="slotProps">
          <slot name="value" v-bind="slotProps" />
        </template>
      </FilterGroupEditor>
      <div v-else class="grid min-w-0 grow items-start gap-2 settings-filter-columns">
        <FilterConditionEditor
          :model-value="child"
          :metadata="metadata"
          :source-fields="sourceFields"
          @update:model-value="group.children[index] = $event"
        >
          <template v-if="$slots.value" #value="slotProps">
            <slot name="value" v-bind="slotProps" />
          </template>
        </FilterConditionEditor>
      </div>
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-tabler-x"
        :aria-label="uiText('filtersRemoveConditionOrBlock')"
        @click="group.children.splice(index, 1)"
      />
    </div>
    <div class="flex flex-wrap gap-2">
      <UButton
        color="neutral"
        variant="outline"
        :disabled="!first || group.children.length >= 20"
        @click="add"
        >{{ uiText('filterAddCondition') }}</UButton
      >
      <UButton
        v-if="canGroup && logic.some((item) => item.value === 'and')"
        color="neutral"
        variant="ghost"
        :disabled="group.children.length >= 20"
        @click="block('and')"
        >{{ uiText('filterAndBlock') }}</UButton
      >
      <UButton
        v-if="canGroup && logic.some((item) => item.value === 'or')"
        color="neutral"
        variant="ghost"
        :disabled="group.children.length >= 20"
        @click="block('or')"
        >{{ uiText('filterOrBlock') }}</UButton
      >
    </div>
  </section>
</template>

<style scoped>
@media (min-width: 640px) {
  .settings-filter-columns:not(:has(.settings-field)) {
    grid-template-columns: 1fr 1fr 2fr;
  }
}
</style>
