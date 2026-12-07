import type { ComputedRef, InjectionKey } from 'vue';
import type { RecordValues } from '@core/records/contracts';
import type { RuleField } from '@core/filters/field-rules';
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
