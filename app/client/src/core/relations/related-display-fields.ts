import { computed } from 'vue';
import { useQueries, useQuery } from '@tanstack/vue-query';
import type {
  FieldDescriptor,
  ObjectDescriptor,
  RelationDescriptor,
} from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { requireInjection } from '@core/runtime/injection';
import { metadataPort, relationsPort } from '@core/runtime/ports';
import { useLabels } from '@core/i18n/use-labels';

import { groupedScheduleField, scheduleColumn } from '@core/records/record-schedule';

export interface RelatedDisplayField {
  key: string;
  label: string;
  section: { key: string; label: string };
  localLabel: string;
  relation: RelationDescriptor;
  target: ObjectDescriptor;
  field: FieldDescriptor;
}

export function useRelatedDisplayFields(
  source: () => ObjectDescriptor | undefined,
  purpose: 'display' | 'export' = 'display',
) {
  const api = requireInjection(metadataPort);
  const labels = useLabels();
  const catalogue = useQuery({
    queryKey: ['metadata', 'catalogue'],
    enabled: computed(() =>
      Boolean(source()?.relations.some((item) => item.cardinality === 'one')),
    ),
    queryFn: ({ signal }) => api.catalogue(signal),
    staleTime: Infinity,
  });
  return computed<RelatedDisplayField[]>(() => {
    const object = source();
    if (!object?.actions['read'] || catalogue.error.value) return [];
    return object.relations.flatMap((relation) => {
      if (relation.cardinality !== 'one' || relation.relatedObjects.length !== 1) return [];
      const sourceField = object.fields.find((field) => field.key === relation.field);
      if (!sourceField?.api.read || sourceField.hidden) return [];
      const target = catalogue.data.value?.objects.find(
        (item) => item.key === relation.relatedObjects[0],
      );
      if (!target?.actions['read']) return [];
      const relationLabel = labels.field(object.key, sourceField.key, sourceField.labelKey);
      const objectLabel = labels.entity(target.key);
      const section = {
        key: relation.field,
        label: objectLabel === relationLabel ? objectLabel : `${objectLabel} (${relationLabel})`,
      };
      const schedule = purpose === 'display' ? scheduleColumn(target) : undefined;
      return target.fields
        .filter(
          (field) =>
            field.api.read &&
            !field.hidden &&
            (purpose === 'export' ||
              field.key === schedule ||
              ((field.presentation.detail || field.presentation.list) &&
                !(field.schedulePart && groupedScheduleField(target, field.key)))) &&
            !['relation', 'relation_many'].includes(field.type),
        )
        .map((field) => {
          const localLabel =
            field.key === schedule
              ? labels.t('recordSchedule')
              : labels.field(target.key, field.key, field.labelKey);
          return {
            key: `${relation.field}.${field.key}`,
            label: `${relationLabel}.${localLabel}`,
            section,
            localLabel,
            relation,
            target,
            field,
          };
        });
    });
  });
}

export function relatedDisplayRecord(page?: { items: readonly RecordEnvelope[] }) {
  const record = page?.items[0];
  return record?.referenceReadable === false ? undefined : record;
}

export function useRelatedDisplayRecords(
  fields: () => readonly RelatedDisplayField[],
  records: () => readonly RecordEnvelope[],
  active: () => boolean,
) {
  const api = requireInjection(relationsPort);
  const batches = computed(() => {
    const relations = new Map(fields().map((item) => [item.relation.field, item]));
    if (!relations.size) return [];
    const anchors = records().map((row) => ({ objectKey: row.objectKey, recordId: row.id }));
    return [...relations.values()].flatMap(({ relation, target }) => {
      const groups = [];
      for (let offset = 0; offset < anchors.length; offset += 50)
        groups.push({ relation, target: target.key, anchors: anchors.slice(offset, offset + 50) });
      return groups;
    });
  });
  const queries = useQueries({
    queries: computed(() =>
      batches.value.map(({ relation, target, anchors }) => ({
        enabled: active(),
        queryKey: ['records', 'relation-previews', relation, anchors, target],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          api.previews(relation, anchors, target, signal),
      })),
    ),
  });
  return computed(() => {
    const byRelation = new Map<string, Map<string, RecordEnvelope>>();
    for (const [index, batch] of batches.value.entries()) {
      const query = queries.value[index];
      if (!query?.data || query.error) continue;
      const byId = byRelation.get(batch.relation.field) ?? new Map<string, RecordEnvelope>();
      for (const [id, page] of Object.entries(query.data)) {
        const record = relatedDisplayRecord(page);
        if (record) byId.set(id, record);
      }
      byRelation.set(batch.relation.field, byId);
    }
    return byRelation;
  });
}
