<script setup lang="ts" generic="TBinding = never">
import { expressionProgramText } from '@core/formulas/expression-source';
import { LocalizedError } from '@core/i18n/localized-error';
import { FieldInputError } from '@core/fields/contracts';

import { isTextConditionOperator } from './condition-types';
import { computed, ref, watch, type Ref } from 'vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { ConditionMetadata, ConditionSourceField } from './condition-types';
import type { Filter, FilterCondition } from '@core/records/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import {
  initialConditionField,
  newFilterRow,
  compileFilters,
  type FilterDraft,
  type FilterValueSlot,
} from './filter-draft';
import type { VNodeChild } from 'vue';
import type { FilterTreeDraft } from './filter-tree';
import FilterGroupEditor from './FilterGroupEditor.vue';
import { readDynamicValue } from './dynamic-value';
defineOptions({ inheritAttrs: false });
const props = defineProps<{
  metadata: ConditionMetadata;
  modelValue: Filter<NoInfer<TBinding>>[];
  sourceFields?: ConditionSourceField[];
  validate?: (filters: Filter<NoInfer<TBinding>>[]) => void;
  bindingParser?: (value: unknown) => TBinding | undefined;
  label?: string;
  size?: 'sm' | 'md';
  embedded?: boolean;
  invalid?: boolean;
}>();
const emit = defineEmits<{
  'update:modelValue': [filters: Filter<TBinding>[]];
  closed: [];
  subjectScope: [scope: string];
}>();
defineSlots<{
  value?: (props: FilterValueSlot<TBinding>) => VNodeChild;
  settings?: () => VNodeChild;
}>();
const registry = requireInjection(fieldsPort);
const labels = useLabels();
const notifications = useNotifications();
const open = ref(false);
// Bindings are opaque authored values, not Vue refs; preserve their generic type
// when Vue makes the enclosing editable tree reactive.
const root = ref<FilterTreeDraft<TBinding>>({ id: '', logic: 'and', children: [] }) as Ref<
  FilterTreeDraft<TBinding>
>;
watch(open, (active) => {
  if (!active) {
    // The modal stays mounted during its closing transition; release the old
    // scoped rows before the owner restores its saved metadata.
    root.value.children = [];
    emit('closed');
  }
});
// A linked validation rule has one record scope shared by all leaves.
function leafCount(group: FilterTreeDraft<TBinding>): number {
  return group.children.reduce((sum, item) => sum + ('logic' in item ? leafCount(item) : 1), 0);
}
const editorMetadata = computed(() => {
  const picker = props.metadata.subjectPicker;
  if (!picker || leafCount(root.value) < 2) return props.metadata;
  return {
    ...props.metadata,
    subjectPicker: {
      ...picker,
      choices: picker.choices.filter((item) => item.scope === picker.scope),
    },
  };
});
function rowFor(filter: FilterCondition<TBinding>): FilterDraft<TBinding> {
  if (filter.op === 'has_blocking')
    throw new LocalizedError('filtersTheTaskWidgetDefinesTheBlockingCondition');
  const field = props.metadata.fields.find((item) => item.key === filter.field)!;
  if (!field) throw new LocalizedError('filtersFieldUnavailable');
  const relation = props.metadata.relations.find((item) => item.field === filter.field);
  const operator =
    relation?.cardinality === 'one' && filter.op === 'has'
      ? 'eq'
      : relation?.cardinality === 'one' && filter.op === 'not_has'
        ? 'ne'
        : filter.op;
  let input: string | boolean = '';
  const binding = 'value' in filter ? props.bindingParser?.(filter.value) : undefined;
  if (
    'value' in filter &&
    filter.value &&
    typeof filter.value === 'object' &&
    '$scope' in filter.value &&
    filter.value.$scope === 'owner' &&
    !props.metadata.filterCapabilities?.ownerOperands
  )
    throw new LocalizedError('filtersInvalidSubstitutionInCondition');
  if (binding !== undefined)
    return { id: crypto.randomUUID(), field: filter.field, op: operator, input: '', binding };
  const dynamic =
    'value' in filter
      ? readDynamicValue(filter.value, props.metadata.filterCapabilities?.ownerOperands)
      : undefined;
  if (dynamic)
    return { id: crypto.randomUUID(), field: filter.field, op: operator, input: '', dynamic };
  if (
    'value' in filter &&
    filter.value &&
    typeof filter.value === 'object' &&
    '$field' in filter.value &&
    typeof filter.value.$field === 'string'
  )
    return {
      id: crypto.randomUUID(),
      field: filter.field,
      op: operator,
      input: '',
      sourceField: filter.value.$field,
    };
  if (props.metadata.relations.some((value) => value.field === field.key) && 'value' in filter)
    input = JSON.stringify(filter.value);
  else if (filter.op === 'in' || filter.op === 'not_in') input = JSON.stringify(filter.value);
  else if (isTextConditionOperator(filter.op) && 'value' in filter) input = String(filter.value);
  else if ('value' in filter) {
    input = registry.resolve(field).handler.toInput(filter.value, {
      field,
      timeZone: labels.timeZone.value,
      locale: labels.locale.value,
    });
  }
  return { id: crypto.randomUUID(), field: filter.field, op: operator, input };
}
function read(filters: Filter<TBinding>[]): FilterTreeDraft<TBinding>['children'] {
  return filters.map((filter) =>
    'logic' in filter
      ? { id: crypto.randomUUID(), logic: filter.logic, children: read(filter.filters) }
      : {
          ...rowFor(filter),
          ...(props.metadata.subjectPicker && filter.left && { left: filter.left }),
        },
  );
}
function show() {
  try {
    root.value = { id: crypto.randomUUID(), logic: 'and', children: read(props.modelValue) };
    if (props.metadata.subjectPicker && !root.value.children.length) {
      const field = initialConditionField(props.metadata);
      if (field) root.value.children.push(newFilterRow(field));
    }
    open.value = true;
  } catch (error) {
    notifications.error(error);
  }
}
function compile(
  group: FilterTreeDraft<TBinding>,
  count = { value: 0 },
  depth = 0,
): Filter<TBinding>[] {
  if (
    (props.metadata.filterCapabilities?.maxDepth !== undefined &&
      depth > props.metadata.filterCapabilities.maxDepth) ||
    !(props.metadata.filterCapabilities?.logicalOperators ?? ['and', 'or']).includes(group.logic)
  )
    throw new LocalizedError('filtersThisFilterDoesNotSupportTheSelected');
  return group.children.flatMap<Filter<TBinding>>((item) => {
    if ('logic' in item) {
      const filters = compile(item, count, depth + 1);
      return filters.length ? [{ logic: item.logic, filters }] : [];
    }
    if (++count.value > 20) throw new LocalizedError('collaborationUpTo20ConditionsAreAllowed');
    if (
      item.left &&
      (!props.metadata.subjectPicker || !expressionProgramText(item.left.$expr).trim())
    )
      throw new LocalizedError('filtersInvalidSubstitutionInCondition');
    return compileFilters(
      [item],
      props.metadata,
      registry,
      labels.timeZone.value,
      labels.locale.value,
      props.bindingParser,
    ).map((leaf) => (item.left ? { ...leaf, left: item.left } : leaf));
  });
}
function apply() {
  try {
    const filters = compile(root.value);
    const value: Filter<TBinding>[] =
      root.value.logic === 'or' && filters.length ? [{ logic: 'or', filters }] : filters;
    props.validate?.(value);
    emit('update:modelValue', value);
    open.value = false;
  } catch (error) {
    notifications.error(error instanceof FieldInputError ? new LocalizedError(error.key) : error);
  }
}
</script>
<template>
  <UButton
    v-bind="$attrs"
    :size="size"
    :color="invalid ? 'error' : 'neutral'"
    :aria-invalid="invalid || undefined"
    variant="outline"
    icon="i-tabler-filter"
    @click="show"
    >{{ label ?? labels.t('filters')
    }}<span v-if="modelValue.length"> · {{ modelValue.length }}</span></UButton
  >
  <section v-if="embedded && open" class="grid gap-3">
    <slot name="settings" />
    <FilterGroupEditor
      v-model="root"
      :metadata="editorMetadata"
      @subject-scope="emit('subjectScope', $event)"
      :source-fields="sourceFields"
      :depth="0"
    >
      <template v-if="$slots.value" #value="slotProps">
        <slot name="value" v-bind="slotProps" />
      </template>
    </FilterGroupEditor>
    <div class="flex gap-2">
      <UButton color="neutral" variant="ghost" @click="root.children = []">{{
        labels.t('clear')
      }}</UButton>
      <UButton color="neutral" variant="ghost" @click="open = false">{{
        labels.t('cancel')
      }}</UButton>
      <UButton class="ml-auto" @click="apply">{{ labels.t('apply') }}</UButton>
    </div>
  </section>
  <UModal
    v-else-if="!embedded"
    v-model:open="open"
    :title="label ?? labels.t('filters')"
    :ui="{ content: 'sm:max-w-4xl' }"
  >
    <template #body>
      <slot name="settings" />
      <FilterGroupEditor
        v-model="root"
        :metadata="editorMetadata"
        @subject-scope="emit('subjectScope', $event)"
        :source-fields="sourceFields"
        :depth="0"
      >
        <template v-if="$slots.value" #value="slotProps">
          <slot name="value" v-bind="slotProps" />
        </template>
      </FilterGroupEditor>
    </template>
    <template #footer>
      <UButton color="neutral" variant="ghost" @click="root.children = []">{{
        labels.t('clear')
      }}</UButton>
      <UButton class="ml-auto" @click="apply">{{ labels.t('apply') }}</UButton>
    </template>
  </UModal>
</template>
