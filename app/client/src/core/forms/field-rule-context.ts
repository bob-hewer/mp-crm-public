import { computed, inject, type ComputedRef, type InjectionKey } from 'vue';
import type { RecordValues } from '@core/records/contracts';
import { fieldRuleState, type RuleField } from '@core/filters/field-rules';
import { recordFieldValues } from '@core/layouts/record-layout';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';

/** Values come from the existing draft owner, including invalid-input markers. */
export const fieldRuleContext: InjectionKey<{
  values: ComputedRef<RecordValues>;
  fields: ComputedRef<readonly RuleField[]>;
  persisted?: ComputedRef<RecordValues>;
  metadata?: ComputedRef<ObjectDescriptor | undefined>;
  record?: ComputedRef<RecordEnvelope | undefined>;
  draftRecordId?: ComputedRef<string | undefined>;
  draftReady?: ComputedRef<boolean>;
}> = Symbol('field rule values');

/** A nested related table may inherit the owning card's draft rather than its own. */
export function useRelationFieldRules(
  props: { metadata: ObjectDescriptor; record?: RecordEnvelope },
  fieldKey: () => string | undefined,
) {
  const scope = inject(fieldRuleContext, undefined);
  const field = computed(() => props.metadata.fields.find((item) => item.key === fieldKey()));
  const state = computed(() => {
    if (!field.value) return undefined;
    const scoped = scope?.record?.value;
    const sameRecord =
      scoped?.id === props.record?.id && scoped?.objectKey === props.record?.objectKey;
    const values =
      scope && sameRecord
        ? scope.values.value
        : recordFieldValues(props.metadata.fields, props.record);
    return fieldRuleState(field.value, values, props.metadata.fields);
  });
  return { field, state };
}
