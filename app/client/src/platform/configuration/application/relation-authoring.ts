import { LocalizedError } from '@core/i18n/localized-error';
import { isPolymorphicRelation, type RelationDescriptor } from '@core/metadata/contracts';
import type { ConfigurationBundle, EntitySource, RelationSource } from './contracts';

export function relationSideKey(objectKey: string, many: boolean): string {
  const words = objectKey
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(' ');
  return `${words[0]!.toLowerCase()}${words.slice(1).join('')}${many ? 's' : ''}`;
}

export function relationMany(kind: RelationSource['kind'], reverse = false) {
  return reverse
    ? ['many_to_one', 'many_to_many', 'polymorphic_to_one', 'polymorphic_to_many'].includes(kind)
    : ['one_to_many', 'many_to_many', 'polymorphic_to_many'].includes(kind);
}

function reverseKind(kind: RelationSource['kind']): RelationSource['kind'] {
  if (kind === 'many_to_one') return 'one_to_many';
  if (kind === 'one_to_many') return 'many_to_one';
  return kind;
}

export function inverseRelationEndpoint(relation: RelationSource, objectKey: string) {
  return isPolymorphicRelation(relation.kind)
    ? relation.targetEndpoints?.[objectKey]
    : relation.target === objectKey
      ? { key: relation.targetKey, field: relation.targetField }
      : undefined;
}

/** Managed definitions may carry compiler-generated target descriptions without an allowlist. */
export function relationTargetObjects(relation: RelationSource) {
  return relation.target
    ? [relation.target]
    : [
        ...new Set([
          ...(relation.allowedTargets ?? []),
          ...Object.keys(relation.targetEndpoints ?? {}),
        ]),
      ];
}

export function inverseRelationEndpoints(relation: RelationSource) {
  return relationTargetObjects(relation).flatMap((objectKey) => {
    const endpoint = inverseRelationEndpoint(relation, objectKey);
    return endpoint?.field ? [{ objectKey, key: endpoint.key, field: endpoint.field }] : [];
  });
}

export interface RelationAddress {
  ownerKey: string;
  key: string;
}

export interface RelationEndpointRow extends RelationAddress {
  id: string;
  owner: EntitySource;
  relation: RelationSource;
  objectKey: string;
  reverse: boolean;
  sideKey: string;
  field: string | undefined;
  otherField: string | undefined;
  relatedObjects: string[];
  kind: RelationSource['kind'];
  many: boolean;
}

/** Project both descriptions of one canonical relation, including fieldless incoming links. */
export function relationEndpointRows(bundle: ConfigurationBundle, objectKey: string) {
  const rows: RelationEndpointRow[] = [];
  for (const owner of bundle.entities) {
    for (const [key, relation] of Object.entries(owner.relations ?? {})) {
      if (relation.deleted) continue;
      const targets = relationTargetObjects(relation);
      for (const reverse of [false, true]) {
        if (reverse ? !targets.includes(objectKey) : owner.key !== objectKey) continue;
        const inverse = inverseRelationEndpoint(relation, reverse ? objectKey : (targets[0] ?? ''));
        rows.push({
          id: JSON.stringify([owner.key, key, objectKey, reverse]),
          ownerKey: owner.key,
          key,
          owner,
          relation,
          objectKey,
          reverse,
          sideKey: reverse
            ? (inverse?.key ??
              inverse?.field ??
              relationSideKey(owner.key, relationMany(relation.kind, true)))
            : key,
          field: reverse ? inverse?.field : relation.sourceField,
          otherField: reverse
            ? relation.sourceField
            : targets.length === 1
              ? inverse?.field
              : undefined,
          relatedObjects: reverse ? [owner.key] : targets,
          kind: reverse ? reverseKind(relation.kind) : relation.kind,
          many: relationMany(relation.kind, reverse),
        });
      }
    }
  }
  return rows;
}

export function sourceRelationDescriptors(
  bundle: ConfigurationBundle,
  objectKey: string,
): RelationDescriptor[] {
  return relationEndpointRows(bundle, objectKey).flatMap((row) =>
    row.field && !row.relation.archived
      ? [
          {
            sourceObject: row.ownerKey,
            key: row.key,
            field: row.field,
            kind: row.relation.kind,
            direction: row.reverse ? ('reverse' as const) : ('forward' as const),
            relatedObjects: row.relatedObjects,
            cardinality: row.many ? ('many' as const) : ('one' as const),
          },
        ]
      : [],
  );
}

function uniqueKey(base: string, occupied: ReadonlySet<string>) {
  const candidate = base.slice(0, 63);
  if (!occupied.has(candidate)) return candidate;
  for (let number = 2; ; number++) {
    const suffix = String(number);
    const next = `${base.slice(0, 63 - suffix.length)}${suffix}`;
    if (!occupied.has(next)) return next;
  }
}

function relationKeys(bundle: ConfigurationBundle, objectKey: string, except?: RelationAddress) {
  const occupied = new Set<string>();
  for (const owner of bundle.entities) {
    for (const [key, relation] of Object.entries(owner.relations ?? {})) {
      if (owner.key === except?.ownerKey && key === except.key) continue;
      if (owner.key === objectKey) occupied.add(key);
      if (relation.target === objectKey && relation.targetKey) occupied.add(relation.targetKey);
      const endpoint = relation.targetEndpoints?.[objectKey];
      if (endpoint?.key) occupied.add(endpoint.key);
    }
  }
  return occupied;
}

export function uniqueRelationKey(
  bundle: ConfigurationBundle,
  objectKey: string,
  base: string,
  reserved: readonly string[] = [],
) {
  return uniqueKey(base, new Set([...relationKeys(bundle, objectKey), ...reserved]));
}

export function uniqueRelationField(
  entity: EntitySource,
  base: string,
  reserved: readonly string[] = [],
) {
  return uniqueKey(base, new Set([...Object.keys(entity.fields), ...reserved]));
}

/** User allows optional editable extensions; identity roles/groups and managed schemas do not. */
export function canAddRelationField(entity: EntitySource | undefined) {
  return Boolean(entity && !entity.serviceManaged && !['Group', 'Role'].includes(entity.key));
}

/** Native publication certifies optional polymorphic inverse fields on protected targets. */
export function canAddInverseRelationField(
  entity: EntitySource | undefined,
  kind: RelationSource['kind'],
) {
  return Boolean(entity && (isPolymorphicRelation(kind) || canAddRelationField(entity)));
}

export function assertRelationKeyAvailable(
  bundle: ConfigurationBundle,
  objectKey: string,
  key: string,
  except?: RelationAddress,
) {
  if (!/^[a-z][A-Za-z0-9]{0,62}$/.test(key)) throw new LocalizedError('relationKeyFormat');
  if (relationKeys(bundle, objectKey, except).has(key))
    throw new LocalizedError('relationKeyOccupied', { name: `${objectKey}.${key}` });
}

export function assertRelationFieldAvailable(
  bundle: ConfigurationBundle,
  objectKey: string,
  field: string,
  except?: RelationAddress,
) {
  for (const owner of bundle.entities) {
    for (const [key, relation] of Object.entries(owner.relations ?? {})) {
      if (owner.key === except?.ownerKey && key === except.key) continue;
      if (
        (owner.key === objectKey && relation.sourceField === field) ||
        inverseRelationEndpoint(relation, objectKey)?.field === field
      )
        throw new LocalizedError('relationFieldOccupied', { name: `${objectKey}.${field}` });
    }
  }
}

export function validateRelationEndpoints(
  bundle: ConfigurationBundle,
  ownerKey: string,
  key: string,
  relation: RelationSource,
  except?: RelationAddress,
) {
  assertRelationKeyAvailable(bundle, ownerKey, key, except);
  assertRelationFieldAvailable(bundle, ownerKey, relation.sourceField, except);
  if (
    isPolymorphicRelation(relation.kind) &&
    (Object.hasOwn(relation, 'targetKey') || relation.targetField)
  )
    throw new LocalizedError('relationPolySeparate');
  if (!isPolymorphicRelation(relation.kind) && Object.hasOwn(relation, 'targetEndpoints'))
    throw new LocalizedError('relationSingleInverse');
  if (relation.targetKey) {
    if (!relation.target) throw new LocalizedError('relationInverseTargetRequired');
    assertRelationKeyAvailable(bundle, relation.target, relation.targetKey, except);
    if (relation.target === ownerKey && relation.targetKey === key)
      throw new LocalizedError('relationDifferentKeys');
  }
  if (relation.target && relation.targetField) {
    if (relation.target === ownerKey && relation.targetField === relation.sourceField)
      throw new LocalizedError('relationDifferentFields');
    assertRelationFieldAvailable(bundle, relation.target, relation.targetField, except);
  }
  for (const [target, endpoint] of Object.entries(relation.targetEndpoints ?? {})) {
    if (!relation.allowedTargets?.includes(target))
      throw new LocalizedError('relationInverseAllowed');
    if (!bundle.entities.some((entity) => entity.key === target))
      throw new LocalizedError('relationInverseMissing');
    assertRelationKeyAvailable(bundle, target, endpoint.key, except);
    if (!/^[a-z][A-Za-z0-9]{0,62}$/.test(endpoint.field))
      throw new LocalizedError('relationInvalidInverseField');
    assertRelationFieldAvailable(bundle, target, endpoint.field, except);
    if (target === ownerKey && (endpoint.key === key || endpoint.field === relation.sourceField))
      throw new LocalizedError('relationDifferentEndpoints');
  }
}
