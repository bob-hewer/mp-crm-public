import { translateUi } from '@core/i18n/ui-text';
import type { InjectionKey, Ref } from 'vue';
import { hashKey, type QueryClient } from '@tanstack/vue-query';
import { z } from 'zod';
import { relationDescriptorSchema, isPolymorphicEndpoint } from '@core/metadata/contracts';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import type { Filter, RecordEnvelope, RecordValues } from '@core/records/contracts';
import type { RecordReference } from './contracts';
import { recordOpenRoute } from '@core/routing/routes';
import { tagColor, tagObjectKey } from '@core/records/tags';
import { cachedRecord } from '@core/records/record-cache';
import { fieldValueSnapshotSchema } from '@core/fields/field-value-snapshot';
import { conditionsSchema } from '@core/filters/conditions-schema';
import { isTextConditionOperator } from '@core/filters/condition-types';

export function publishedReferenceRoute(record: RecordEnvelope) {
  if (record.referenceReadable === false || !record.referencePresentation?.open) return undefined;
  return record.referencePresentation.open === 'user'
    ? { name: 'user-detail', params: { userId: record.id } }
    : recordOpenRoute(record.objectKey, record.id);
}

export function referenceTagColor(record: RecordEnvelope | undefined, objectColor?: string) {
  return (
    record?.referencePresentation?.color ??
    (record?.objectKey === tagObjectKey ? tagColor(record) : undefined) ??
    objectColor
  );
}

export interface RelationFormContext {
  metadata: ObjectDescriptor;
  record?: RecordEnvelope;
  values: Ref<RecordValues>;
}
export const relationFormContext = Symbol('Relation form') as InjectionKey<RelationFormContext>;

export function relationReferences(
  value: unknown,
  relation: RelationDescriptor,
): RecordReference[] {
  const list = Array.isArray(value) ? value : value == null ? [] : [value];
  return list.flatMap((item): RecordReference[] => {
    if (typeof item === 'string')
      return [{ objectKey: relation.relatedObjects[0] ?? '', recordId: item }];
    if (
      item &&
      typeof item === 'object' &&
      'objectKey' in item &&
      'recordId' in item &&
      typeof item.objectKey === 'string' &&
      typeof item.recordId === 'string'
    )
      return [{ objectKey: item.objectKey, recordId: item.recordId }];
    return [];
  });
}
export function relationValue(items: RecordReference[], relation: RelationDescriptor): unknown {
  const values = items.map((item) => (isPolymorphicEndpoint(relation) ? item : item.recordId));
  return relation.cardinality === 'many' ? values : (values[0] ?? null);
}

const baselinePage = z
  .object({
    items: z.array(z.object({ objectKey: z.string(), id: z.uuid() })),
    total: z.number().int().nonnegative(),
  })
  .refine((page) => page.total === page.items.length);

/** Derive a complete membership baseline from existing Query projections only. */
export function cachedRelationValue(
  cache: QueryClient,
  address: { objectKey: string; recordId: string; fieldKey: string },
): { value: unknown } | undefined {
  const metadata = cache.getQueryData<ObjectDescriptor>(['metadata', 'object', address.objectKey]);
  const descriptor = metadata?.relations.find((relation) => relation.field === address.fieldKey);
  const latest = cachedRecord(cache, address.objectKey, address.recordId);
  if (metadata && descriptor && latest) {
    for (const query of cache.getQueryCache().findAll({ queryKey: ['records', 'relation'] })) {
      if (query.queryKey[3] !== 'value') continue;
      const snapshot = fieldValueSnapshotSchema.safeParse(query.state.data);
      if (
        snapshot.success &&
        snapshot.data.objectKey === address.objectKey &&
        snapshot.data.recordId === address.recordId &&
        snapshot.data.fieldKey === address.fieldKey &&
        snapshot.data.atVersion === latest.version &&
        snapshot.data.modelRevision === metadata.modelRevision &&
        snapshot.data.policyRevision === metadata.policyRevision
      )
        return { value: snapshot.data.value };
    }
    const inspect = (value: unknown): { value: unknown } | undefined => {
      if (Array.isArray(value)) {
        for (const item of value) {
          const found = inspect(item);
          if (found) return found;
        }
        return;
      }
      if (!value || typeof value !== 'object') return;
      const row = value as Record<string, unknown>;
      if (
        row['objectKey'] === address.objectKey &&
        row['id'] === address.recordId &&
        row['version'] === latest.version &&
        row['relationPreviews'] &&
        typeof row['relationPreviews'] === 'object'
      ) {
        const raw = (row['relationPreviews'] as Record<string, unknown>)[address.fieldKey];
        if (raw && typeof raw === 'object') {
          const page = raw as Record<string, unknown>;
          if (
            page['complete'] === true &&
            page['displayOnly'] !== true &&
            page['atVersion'] === latest.version &&
            page['policyRevision'] === metadata.policyRevision &&
            page['modelRevision'] === metadata.modelRevision
          ) {
            const parsed = baselinePage.safeParse(page);
            if (parsed.success)
              return {
                value: relationValue(
                  parsed.data.items.map((item) => ({
                    objectKey: item.objectKey,
                    recordId: item.id,
                  })),
                  descriptor,
                ),
              };
          }
        }
      }
      for (const key of ['items', 'pages']) {
        const found = inspect(row[key]);
        if (found) return found;
      }
    };
    for (const query of cache.getQueryCache().findAll({ queryKey: ['records'] })) {
      const found = inspect(query.state.data);
      if (found) return found;
    }
  }
  let result: { value: unknown; updated: number } | undefined;
  const batches = new Map<
    string,
    {
      descriptor: RelationDescriptor;
      pages: Map<string, { references: RecordReference[]; updated: number }>;
    }
  >();
  const references = (raw: unknown) => {
    const page = baselinePage.safeParse(raw);
    return page.success
      ? page.data.items.map((row) => ({ objectKey: row.objectKey, recordId: row.id }))
      : undefined;
  };
  const accept = (items: RecordReference[], descriptor: RelationDescriptor, updated: number) => {
    if (!result || updated > result.updated)
      result = { value: relationValue(items, descriptor), updated };
  };
  for (const query of cache.getQueryCache().findAll({ queryKey: ['records'] })) {
    const key = query.queryKey;
    if (key[1] === 'relation') {
      const location = key[2];
      if (
        !location ||
        typeof location !== 'object' ||
        !('anchor' in location) ||
        !('descriptor' in location)
      )
        continue;
      const anchor = location.anchor;
      if (
        !anchor ||
        typeof anchor !== 'object' ||
        !('objectKey' in anchor) ||
        !('recordId' in anchor) ||
        anchor.objectKey !== address.objectKey ||
        anchor.recordId !== address.recordId ||
        key[3] !== 0 ||
        Boolean(key[4])
      )
        continue;
      const descriptor = relationDescriptorSchema.safeParse(location.descriptor);
      if (!descriptor.success || descriptor.data.field !== address.fieldKey) continue;
      const items = references(query.state.data);
      if (items) accept(items, descriptor.data, query.state.dataUpdatedAt);
    } else if (key[1] === 'relation-previews') {
      const descriptor = relationDescriptorSchema.safeParse(key[2]);
      if (
        !descriptor.success ||
        descriptor.data.field !== address.fieldKey ||
        !Array.isArray(key[3]) ||
        !key[3].some(
          (anchor: RecordReference) =>
            anchor.objectKey === address.objectKey && anchor.recordId === address.recordId,
        ) ||
        typeof key[4] !== 'string'
      )
        continue;
      const raw = query.state.data;
      if (!raw || typeof raw !== 'object') continue;
      const items = references((raw as Record<string, unknown>)[address.recordId]);
      if (!items) continue;
      const identity = hashKey([descriptor.data]);
      const group = batches.get(identity) ?? { descriptor: descriptor.data, pages: new Map() };
      group.pages.set(key[4], { references: items, updated: query.state.dataUpdatedAt });
      batches.set(identity, group);
    }
  }
  for (const { descriptor, pages } of batches.values()) {
    if (!descriptor.relatedObjects.every((key) => pages.has(key))) continue;
    const values = descriptor.relatedObjects.map((key) => pages.get(key)!);
    accept(
      values.flatMap((page) => page.references),
      descriptor,
      Math.min(...values.map((page) => page.updated)),
    );
  }
  return result && { value: result.value };
}

/** Never guess between several relationships to the same type. */
export function inverseCreateRelation(
  endpoint: RelationDescriptor,
  target: ObjectDescriptor,
  sourceObjectKey: string,
) {
  return target.relations.find(
    (relation) =>
      relation.sourceObject === endpoint.sourceObject &&
      relation.key === endpoint.key &&
      relation.direction !== endpoint.direction &&
      relation.relatedObjects.includes(sourceObjectKey),
  );
}

export function relatedCreatePreset(
  source: Pick<ObjectDescriptor, 'relations'>,
  values: RecordValues,
  target: ObjectDescriptor,
  endpoint?: RelationDescriptor,
  parent?: RecordReference,
): RecordValues {
  const result: RecordValues = {};
  for (const destination of target.relations) {
    const field = target.fields.find((item) => item.key === destination.field);
    if (
      !field?.uiEditable ||
      !Object.hasOwn(target.valuesSchemas.create.properties, destination.field)
    )
      continue;
    const compatible = source.relations.filter(
      (item) =>
        item.relatedObjects.some((key) => destination.relatedObjects.includes(key)) &&
        Object.hasOwn(values, item.field),
    );
    const matching =
      compatible.find((item) => item.field === destination.field) ??
      (compatible.length === 1 ? compatible[0] : undefined);
    if (!matching) continue;
    const references = relationReferences(values[matching.field], matching).filter((item) =>
      destination.relatedObjects.includes(item.objectKey),
    );
    if (destination.cardinality === 'one' && references.length > 1) continue;
    if (references.length) result[destination.field] = relationValue(references, destination);
  }
  const inverse = endpoint && parent && inverseCreateRelation(endpoint, target, parent.objectKey);
  if (inverse && parent && Object.hasOwn(target.valuesSchemas.create.properties, inverse.field)) {
    result[inverse.field] = relationValue([parent], inverse);
  }
  return result;
}

export function linkedRelationFilterSources(filters: readonly Filter[]): string[] {
  return filters.flatMap((filter) => {
    if ('logic' in filter) return linkedRelationFilterSources(filter.filters);
    const value = 'value' in filter ? filter.value : undefined;
    if (
      value &&
      typeof value === 'object' &&
      '$field' in value &&
      typeof value.$field === 'string' &&
      value.$field.includes('.') &&
      !('$scope' in value && value.$scope === 'record')
    )
      return [value.$field];
    return [];
  });
}

export function resolveRelationFilters(
  filters: Filter[],
  values: RecordValues,
  relations: readonly RelationDescriptor[] = [],
  resolveLinked?: (path: string) => unknown,
): Filter[] {
  return filters.map((filter) => {
    if ('logic' in filter)
      return {
        ...filter,
        filters: resolveRelationFilters(filter.filters, values, relations, resolveLinked),
      };
    if (
      'value' in filter &&
      filter.value &&
      typeof filter.value === 'object' &&
      '$field' in filter.value &&
      !('$scope' in filter.value && filter.value.$scope === 'record')
    ) {
      const key = filter.value.$field;
      if (typeof key !== 'string')
        throw new Error(translateUi('relationsCompleteTheFieldThatDeterminesTheAvailable'));
      let value = Object.hasOwn(values, key) ? values[key] : resolveLinked?.(key);
      if (value == null || typeof value === 'symbol')
        throw new Error(translateUi('relationsCompleteTheFieldThatDeterminesTheAvailable'));
      const source = relations.find((relation) => relation.field === key);
      if (source) {
        const references = relationReferences(value, source);
        value = source.cardinality === 'many' ? references : references[0];
        if (value === undefined)
          throw new Error(translateUi('relationsCompleteTheFieldThatDeterminesTheAvailable'));
      }
      if (isTextConditionOperator(filter.op) && typeof value === 'number') value = String(value);
      return conditionsSchema.parse([{ ...filter, value }])[0]!;
    }
    return filter;
  });
}
