import type { ConfigurationBundle, EditorCapabilities } from './contracts';
import { fieldSettingsPolicy, readableSourceFields } from './source-field-catalogue';
import { relationEndpointRows } from './relation-authoring';
import type { ContextConfigurationRequest } from '@core/runtime/ports';

export type { ContextConfigurationRequest } from '@core/runtime/ports';

export function contextEntity(
  bundle: ConfigurationBundle,
  target: ContextConfigurationRequest,
  managedFactoryFields?: Record<string, string[]>,
  capabilities?: Pick<
    EditorCapabilities,
    'envelopeFields' | 'fieldSettingsPolicy' | 'objectSettingsPolicy'
  >,
) {
  const entity = bundle.entities.find((item) => item.key === target.objectKey);
  if (
    entity &&
    target.kind === 'object' &&
    capabilities?.objectSettingsPolicy?.[entity.key]?.editor === false
  )
    return;
  if (
    entity &&
    target.kind === 'field' &&
    target.key &&
    fieldSettingsPolicy(capabilities, entity.key, target.key, entity.fields[target.key])?.editor ===
      false
  )
    return;
  if (!entity?.serviceManaged) return entity;
  if (target.kind === 'object' && !target.create) return entity;
  if (target.kind !== 'field' || target.create || !target.key) return;
  const field = readableSourceFields(entity, capabilities?.envelopeFields)[target.key];
  const policy = fieldSettingsPolicy(
    capabilities,
    entity.key,
    target.key,
    entity.fields[target.key],
  );
  if (field && !field.archived && policy?.allowedPaths.length) return entity;
  if (!target.layoutField) return;
  const shipped = managedFactoryFields?.[entity.key];
  if (
    field &&
    !field.archived &&
    !field.workflowService &&
    shipped &&
    !shipped.includes(target.key)
  )
    return entity;
}

/** Resolve either endpoint of a displayed relation to its editable source definition. */
export function relationDefinition(
  bundle: ConfigurationBundle,
  objectKey: string,
  fieldKey: string,
) {
  const rows = relationEndpointRows(bundle, objectKey);
  const row =
    rows.find((item) => item.field === fieldKey) ?? rows.find((item) => item.sideKey === fieldKey);
  if (row) return { entity: row.owner, key: row.key };
}
