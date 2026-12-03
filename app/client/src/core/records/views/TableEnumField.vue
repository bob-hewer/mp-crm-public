<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { fieldRuleState } from '@core/filters/field-rules';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { useLabels } from '@core/i18n/use-labels';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '../contracts';
import { useRecordActions } from '../use-record-actions';

const props = defineProps<{
  field: FieldDescriptor;
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  disabled?: boolean;
}>();
const emit = defineEmits<{ edit: [event: Event] }>();
const labels = useLabels();
const actions = useRecordActions();
const context = inject(fieldRuleContext, undefined);
const open = ref(false);
const rules = computed(() =>
  fieldRuleState(props.field, context?.values.value ?? props.record.values, props.metadata.fields),
);
const editable = computed(
  () =>
    props.metadata.actions['update'] === true &&
    props.field.uiEditable &&
    props.field.inlineEditable &&
    !props.field.computed &&
    rules.value.editable,
);
const options = computed(() =>
  enumOptions(props.field.config).map((option) => ({
    ...option,
    label: labels.enumLabel(props.metadata.key, props.field.key, option.key, option.label),
  })),
);
const value = computed(() => props.record.values[props.field.key]);
const selected = computed(() => options.value.find((option) => option.key === value.value));
const label = computed(
  () =>
    selected.value?.label ?? (typeof value.value === 'string' ? value.value : labels.t('choose')),
);
async function choose(next: string | null) {
  if (!editable.value || props.disabled || actions.busy.value) return;
  if (
    next === value.value ||
    (await actions.update(props.record, { [props.field.key]: next }, props.metadata.modelRevision))
  )
    open.value = false;
}
</script>
<template>
  <div v-if="rules.visible" class="table-enum-field">
    <OptionPillMenu
      v-if="editable"
      v-model:open="open"
      :options="options"
      :values="typeof value === 'string' ? [value] : []"
      :label="labels.field(metadata.key, field.key)"
      :placeholder="labels.t('choose')"
      :required="rules.required"
      :disabled="disabled || actions.busy.value"
      :close-on-select="false"
      :extra-items="
        field.config['allowCustomOptions'] === true
          ? [
              {
                label: labels.t('newOption'),
                icon: 'i-tabler-plus',
                onSelect: (event: Event) => emit('edit', event),
              },
            ]
          : []
      "
      @change="choose($event[0] ?? null)"
    />
    <OptionPill v-else :label="label" :color="selected?.color" />
  </div>
</template>
