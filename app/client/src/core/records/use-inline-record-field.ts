import { computed, inject } from 'vue';
import { fieldRuleState } from '@core/filters/field-rules';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { recordFieldValues } from '@core/layouts/record-layout';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from './contracts';

export function useInlineRecordField(props: {
  field: FieldDescriptor;
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
}) {
  const context = inject(fieldRuleContext, undefined);
  const values = computed(
    () => context?.values.value ?? recordFieldValues(props.metadata.fields, props.record),
  );
  const rules = computed(() => fieldRuleState(props.field, values.value, props.metadata.fields));
  const editable = computed(
    () =>
      props.metadata.actions['update'] === true &&
      props.field.uiEditable &&
      props.field.inlineEditable &&
      !props.field.computed &&
      rules.value.editable,
  );
  return { values, rules, editable };
}
