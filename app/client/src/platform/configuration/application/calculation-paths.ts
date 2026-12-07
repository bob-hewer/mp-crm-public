import { isPolymorphicRelation } from '@core/metadata/contracts';
import type { ConfigurationBundle, EntitySource, FieldSource } from './contracts';
import { readableSourceFields } from './source-field-catalogue';
import { relationEndpointRows } from './relation-authoring';

export interface CalculationPathChoice {
  value: string;
  label: string;
  type?: string;
  many: boolean;
  targetObject: string;
  config: Record<string, unknown>;
  relationHops: number;
}

/** Follow derived sources for editor options, just as publication follows result_config. */
function resultConfig(
  bundle: ConfigurationBundle,
  entity: EntitySource,
  key: string,
  envelopeFields: Readonly<Record<string, FieldSource>>,
  seen = new Set<string>(),
): Record<string, unknown> {
  const identity = `${entity.key}.${key}`;
  if (seen.has(identity)) return {};
  const field = readableSourceFields(entity, envelopeFields)[key];
  if (!field) return {};
  if (!['lookup', 'rollup'].includes(field.type)) return field.config ?? {};
  const calculation = field.config?.['calculation'];
  if (!calculation || typeof calculation !== 'object' || Array.isArray(calculation)) return {};
  const spec = calculation as Record<string, unknown>;
  if (field.type === 'rollup' && ['count', 'count_distinct'].includes(String(spec['aggregate'])))
    return {};
  const path = resolveScalarPath(bundle, entity, String(spec['path'] ?? ''));
  if (!path) return {};
  return resultConfig(
    bundle,
    path.target,
    path.field,
    envelopeFields,
    new Set([...seen, identity]),
  );
}

interface RelationEndpoint {
  key: string;
  target: EntitySource;
  many: boolean;
}

function relationEndpoints(bundle: ConfigurationBundle, entity: EntitySource): RelationEndpoint[] {
  const result: RelationEndpoint[] = [];
  for (const row of relationEndpointRows(bundle, entity.key)) {
    if (
      row.relation.archived ||
      !row.field ||
      entity.fields[row.field]?.archived ||
      entity.fields[row.field]?.deleted
    )
      continue;
    for (const objectKey of row.relatedObjects) {
      const target = bundle.entities.find((candidate) => candidate.key === objectKey);
      if (!target || target.archived || target.deleted) continue;
      result.push({
        key:
          !row.reverse && isPolymorphicRelation(row.relation.kind)
            ? `${row.field}.${objectKey}`
            : row.field,
        target,
        many: row.many,
      });
    }
  }
  return result.filter(
    (endpoint, index) => result.findIndex((candidate) => candidate.key === endpoint.key) === index,
  );
}

/** The explicit polymorphic object qualifier belongs to one relation hop. */
function resolveScalarPath(bundle: ConfigurationBundle, source: EntitySource, path: string) {
  const segments = path.split('.');
  let target = source;
  let many = false;
  let hops = 0;
  while (segments.length > 1) {
    const endpoint = relationEndpoints(bundle, target).find((item) => {
      const keys = item.key.split('.');
      return keys.length < segments.length && keys.every((key, index) => key === segments[index]);
    });
    if (!endpoint || ++hops > 2) return undefined;
    segments.splice(0, endpoint.key.split('.').length);
    many ||= endpoint.many;
    target = endpoint.target;
  }
  return { target, field: segments[0] ?? '', many };
}

function derivedType(
  bundle: ConfigurationBundle,
  entity: EntitySource,
  fieldKey: string,
  envelopeFields: Readonly<Record<string, FieldSource>>,
  seen = new Set<string>(),
): string | undefined {
  const identity = `${entity.key}.${fieldKey}`;
  if (seen.has(identity)) return undefined;
  const field = readableSourceFields(entity, envelopeFields)[fieldKey];
  if (!field) return undefined;
  if (field.type === 'expression') return 'short_text';
  if (field.type !== 'lookup' && field.type !== 'rollup') return field.type;
  const calculation = field.config?.['calculation'];
  if (!calculation || typeof calculation !== 'object' || Array.isArray(calculation))
    return undefined;
  const aggregate = String((calculation as Record<string, unknown>)['aggregate'] ?? '');
  if (field.type === 'rollup' && (aggregate === 'count' || aggregate === 'count_distinct'))
    return 'integer';
  const path = resolveScalarPath(
    bundle,
    entity,
    String((calculation as Record<string, unknown>)['path'] ?? ''),
  );
  if (!path) return undefined;
  const result = derivedType(
    bundle,
    path.target,
    path.field,
    envelopeFields,
    new Set([...seen, identity]),
  );
  if (!result) return undefined;
  if (field.type === 'lookup' && path.many)
    return {
      short_text: 'string_array',
      long_text: 'string_array',
      uuid: 'string_array',
      auto_number: 'string_array',
      url: 'multi_url',
      email: 'multi_email',
      phone: 'multi_phone',
      enum: 'multi_enum',
      string_array: 'string_array',
      multi_url: 'multi_url',
      multi_email: 'multi_email',
      multi_phone: 'multi_phone',
      multi_enum: 'multi_enum',
    }[result];
  return field.type === 'rollup' && aggregate === 'avg' && result === 'integer'
    ? 'decimal'
    : result;
}

/** Produces server-addressable paths without embedding object-specific knowledge in the form. */
export function calculationPathChoices(
  bundle: ConfigurationBundle,
  source: EntitySource,
  fieldLabel: (objectKey: string, fieldKey: string) => string,
  envelopeFields: Readonly<Record<string, FieldSource>> = {},
): CalculationPathChoice[] {
  const result: CalculationPathChoice[] = Object.entries(
    readableSourceFields(source, envelopeFields),
  )
    .filter(
      ([, field]) => !field.archived && field.type !== 'relation' && field.type !== 'relation_many',
    )
    .map(([key]) => ({
      value: key,
      label: fieldLabel(source.key, key),
      type: derivedType(bundle, source, key, envelopeFields),
      many: false,
      targetObject: source.key,
      config: resultConfig(bundle, source, key, envelopeFields),
      relationHops: 0,
    }));

  const visit = (
    entity: EntitySource,
    prefix: string,
    parentLabel: string,
    inheritedMany: boolean,
    depth: number,
  ) => {
    if (depth > 2) return;
    for (const endpoint of relationEndpoints(bundle, entity)) {
      const relationKey = endpoint.key;
      const target = endpoint.target;
      if (depth > 1 && target.key === source.key) continue;
      const path = prefix ? `${prefix}.${relationKey}` : relationKey;
      const relationLabel = [parentLabel, fieldLabel(entity.key, relationKey)]
        .filter(Boolean)
        .join(' → ');
      const many = inheritedMany || endpoint.many;
      result.push({
        value: path,
        label: relationLabel,
        many,
        targetObject: target.key,
        config: {},
        relationHops: depth,
      });
      for (const [fieldKey, targetField] of Object.entries(
        readableSourceFields(target, envelopeFields),
      )) {
        if (
          targetField.archived ||
          targetField.type === 'relation' ||
          targetField.type === 'relation_many'
        )
          continue;
        result.push({
          value: `${path}.${fieldKey}`,
          label: `${relationLabel} → ${fieldLabel(target.key, fieldKey)}`,
          type: derivedType(bundle, target, fieldKey, envelopeFields),
          many,
          targetObject: target.key,
          config: resultConfig(bundle, target, fieldKey, envelopeFields),
          relationHops: depth,
        });
      }
      visit(target, path, relationLabel, many, depth + 1);
    }
  };
  visit(source, '', '', false, 1);
  return result;
}
