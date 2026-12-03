import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
export function isEditableField(
  descriptor: ObjectDescriptor,
  field: FieldDescriptor,
  mode: 'create' | 'patch',
): boolean {
  return (
    Object.hasOwn(descriptor.valuesSchemas[mode].properties, field.key) &&
    (field.editability === 'editable' ||
      (field.editability === 'read_only' && !!field.rules?.editable) ||
      (mode === 'create' && field.editability === 'read_only_after_create')) &&
    !field.computed
  );
}

export function editableFields(
  descriptor: ObjectDescriptor,
  mode: 'create' | 'patch',
): FieldDescriptor[] {
  return descriptor.fields.filter((field) => isEditableField(descriptor, field, mode));
}
