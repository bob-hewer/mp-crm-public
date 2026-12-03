import { booleanNullable } from '@core/fields/handlers/boolean-handler';
import type { FieldRuntime } from '@core/fields/contracts';
import { FieldInputError } from '@core/fields/contracts';
import { draftValue, type DraftEntry } from '@core/forms/record-draft';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';

export function bulkEditableFields(metadata: ObjectDescriptor) {
  return metadata.fields.filter(
    (field) =>
      field.type !== 'relation_many' &&
      !field.hidden &&
      !field.computed &&
      field.api.read &&
      field.api.write &&
      field.uiEditable &&
      field.editability === 'editable' &&
      Object.hasOwn(metadata.valuesSchemas.patch.properties, field.key),
  );
}

export function canClearBulkField(field: FieldDescriptor) {
  return !field.required && (field.resultType !== 'boolean' || booleanNullable(field));
}

export function bulkFieldValue(
  field: FieldDescriptor,
  action: 'change' | 'clear',
  entry: DraftEntry,
  runtime: FieldRuntime,
  timeZone: string,
  locale: string,
): unknown {
  if (action === 'clear' && !canClearBulkField(field)) throw new FieldInputError('required');
  const value = draftValue(
    field,
    action === 'clear' ? { state: 'null', input: '' } : entry,
    runtime,
    timeZone,
    locale,
  );
  if (
    action === 'change' &&
    (value == null || (Array.isArray(value) && !value.length) || (field.required && value === ''))
  )
    throw new FieldInputError('required');
  return value;
}
