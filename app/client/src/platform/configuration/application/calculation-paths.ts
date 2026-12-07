import { isPolymorphicRelation, type ObjectDescriptor } from '@core/metadata/contracts';
import type { ConfigurationBundle, EntitySource, FieldSource } from './contracts';
import { readableSourceFields } from './source-field-catalogue';
import { relationEndpointRows } from './relation-authoring';

export interface CalculationPathChoice {
  value: string;
  label: string;
  type?: string;
  fieldKey?: string;
  many: boolean;
  targetObject: string;
  config: Record<string, unknown>;
  relationHops: number;
}

type PublishedDefinitions = Readonly<Record<string, ObjectDescriptor | undefined>>;
type SourceResult = Pick<CalculationPathChoice, 'type' | 'config'>;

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

/** Load the resolved types through the same two hops used by the authoring catalogue. */
export function expressionSourceObjects(bundle: ConfigurationBundle, source: EntitySource) {
  const firstHop = new Set(relationEndpoints(bundle, source).map((endpoint) => endpoint.target));
  const objects = new Set([
    source,
    ...firstHop,
    ...[...firstHop].flatMap((entity) =>
      relationEndpoints(bundle, entity).map((item) => item.target),
    ),
  ]);
  return [...objects]
    .filter((entity) =>
      Object.values(entity.fields).some(
        (field) =>
          !field.archived &&
          !field.deleted &&
          ['expression', 'lookup', 'rollup'].includes(field.type),
      ),
    )
    .map((entity) => entity.key);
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

/** Follow draft paths and use published descriptors for the types that the server infers. */
function sourceResult(
  bundle: ConfigurationBundle,
  entity: EntitySource,
  fieldKey: string,
  envelopeFields: Readonly<Record<string, FieldSource>>,
  definitions: PublishedDefinitions,
  seen = new Set<string>(),
): SourceResult {
  const identity = `${entity.key}.${fieldKey}`;
  if (seen.has(identity)) return { config: {} };
  const field = readableSourceFields(entity, envelopeFields)[fieldKey];
  if (!field) return { config: {} };
  const publishedResult = () => {
    const resolved = definitions[entity.key]?.fields.find(
      (item) => item.key === fieldKey && item.type === field.type,
    );
    return { type: resolved?.resultType, config: resolved?.config ?? {} };
  };
  if (field.type === 'expression') {
    return typeof field.config?.['source'] === 'string'
      ? publishedResult()
      : { type: 'short_text', config: field.config ?? {} };
  }
  if (field.type !== 'lookup' && field.type !== 'rollup')
    return { type: field.type, config: field.config ?? {} };
  const calculation = field.config?.['calculation'];
  if (!calculation || typeof calculation !== 'object' || Array.isArray(calculation))
    return { config: {} };
  const aggregate = String((calculation as Record<string, unknown>)['aggregate'] ?? '');
  if (field.type === 'rollup' && (aggregate === 'count' || aggregate === 'count_distinct'))
    return { type: 'integer', config: {} };
  const path = resolveScalarPath(
    bundle,
    entity,
    String((calculation as Record<string, unknown>)['path'] ?? ''),
  );
  if (!path) return { config: {} };
  const result = sourceResult(
    bundle,
    path.target,
    path.field,
    envelopeFields,
    definitions,
    new Set([...seen, identity]),
  );
  // Dependencies of a published lookup or rollup may reach past the visible catalogue.
  if (!result.type) return publishedResult();
  if (field.type === 'lookup' && path.many) {
    const type = {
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
    }[result.type];
    return { ...result, type };
  }
  return field.type === 'rollup' && aggregate === 'avg' && result.type === 'integer'
    ? { ...result, type: 'decimal' }
    : result;
}

/** Produces server-addressable paths without embedding object-specific knowledge in the form. */
export function calculationPathChoices(
  bundle: ConfigurationBundle,
  source: EntitySource,
  fieldLabel: (objectKey: string, fieldKey: string) => string,
  envelopeFields: Readonly<Record<string, FieldSource>> = {},
  definitions: PublishedDefinitions = {},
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
      fieldKey: key,
      many: false,
      targetObject: source.key,
      relationHops: 0,
      ...sourceResult(bundle, source, key, envelopeFields, definitions),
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
          fieldKey,
          many,
          targetObject: target.key,
          relationHops: depth,
          ...sourceResult(bundle, target, fieldKey, envelopeFields, definitions),
        });
      }
      visit(target, path, relationLabel, many, depth + 1);
    }
  };
  visit(source, '', '', false, 1);
  return result;
}
