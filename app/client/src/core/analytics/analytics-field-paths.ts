import {
  isPolymorphicEndpoint,
  type FieldDescriptor,
  type ObjectDescriptor,
} from '@core/metadata/contracts';

export function analyticsFields(
  source: ObjectDescriptor,
  objects: readonly ObjectDescriptor[],
  label: (object: string, field: string) => string,
) {
  const item = (object: ObjectDescriptor, field: FieldDescriptor, prefix = '', heading = '') => ({
    field,
    value: prefix + field.key,
    label: heading + label(object.key, field.key),
  });
  const result = source.fields
    .filter((field) => field.api.read)
    .map((field) => item(source, field));
  for (const endpoint of source.relations) {
    if (
      isPolymorphicEndpoint(endpoint) ||
      endpoint.relatedObjects.length !== 1 ||
      endpoint.relatedObjects[0] === source.key
    )
      continue;
    const sourceField = source.fields.find((field) => field.key === endpoint.field);
    const target = objects.find((object) => object.key === endpoint.relatedObjects[0]);
    if (!sourceField?.api.read || !target?.actions.read) continue;
    const heading = label(source.key, sourceField.key) + ' → ';
    for (const field of target.fields) {
      if (!field.api.read || ['relation', 'relation_many'].includes(field.type)) continue;
      result.push(item(target, field, sourceField.key + '.', heading));
    }
  }
  return result;
}
