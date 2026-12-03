import { translateUi } from '@core/i18n/ui-text';
import { LocalizedError } from '@core/i18n/localized-error';
import { Temporal } from 'temporal-polyfill';
import { z } from 'zod';
import type { ConditionMetadata } from '@core/filters/condition-types';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { Filter } from '@core/records/contracts';
import { enumOptions } from '@core/fields/handlers/enum-handler';

function descriptor(
  key: string,
  type: string,
  operators: string[],
  config: Record<string, unknown> = {},
): FieldDescriptor {
  return {
    key,
    type,
    resultType: type,
    required: false,
    editability: 'read_only',
    configuredEditability: 'read_only',
    computed: false,
    previewInputs: [],
    storage: 'virtual',
    writable: false,
    uiEditable: false,
    inlineEditable: false,
    copyable: false,
    api: { read: true, write: false },
    query: { filter: true, sort: false, search: false },
    presentation: {
      create: false,
      detail: false,
      compact: false,
      list: false,
      layoutEditor: false,
    },
    config,
    filterOperators: operators,
    sortable: false,
    searchable: false,
  };
}
export function feedConditionMetadata(
  metadata: ObjectDescriptor,
  fieldLabel: (key: string) => string,
): ConditionMetadata {
  return {
    key: metadata.key,
    fields: [
      descriptor('author', 'relation', ['eq']),
      descriptor('createdAt', 'datetime', ['gte', 'lte']),
      descriptor('field', 'enum', ['eq'], {
        options: metadata.fields
          .filter((field) => field.showInFeed && field.api.read)
          .map((field) => ({ key: field.key, label: fieldLabel(field.key) })),
      }),
      descriptor('eventType', 'enum', ['eq'], {
        options: [
          { key: 'record.create', label: translateUi('permissionCreate') },
          { key: 'record.update', label: translateUi('editability') },
          { key: 'record.calculate', label: translateUi('collaborationCalculation') },
        ],
      }),
    ],
    relations: [
      {
        sourceObject: metadata.key,
        key: 'author',
        field: 'author',
        kind: 'many_to_one',
        direction: 'forward',
        cardinality: 'one',
        relatedObjects: ['User'],
      },
    ],
    labels: {
      author: translateUi('collaborationChangedBy'),
      createdAt: translateUi('collaborationTimeChanged'),
      field: translateUi('collaborationFieldChanged'),
      eventType: translateUi('collaborationChangeType'),
    },
    filterCapabilities: { logicalOperators: ['and'], maxDepth: 0, dynamicValues: false },
    referenceCandidates: { author: 'labels' },
  };
}

/** The feed API has fixed conjunctive criteria; unsupported builder payloads fail locally. */
export function feedCriteria(
  filters: readonly Filter[],
  metadata: ConditionMetadata,
): Record<string, string> {
  if (filters.length > 20) throw new LocalizedError('collaborationUpTo20ConditionsAreAllowed');
  const criteria: Record<string, string> = {};
  let since: Temporal.Instant | undefined;
  let until: Temporal.Instant | undefined;
  for (const filter of filters) {
    if ('logic' in filter)
      throw new LocalizedError('collaborationTheFeedSupportsANDConditionsWithoutNested');
    const field = metadata.fields.find((field) => field.key === filter.field);
    if (!field || !field.filterOperators.includes(filter.op) || !('value' in filter))
      throw new LocalizedError('collaborationUnavailableFeedFieldOrFilterCondition');
    if (filter.field === 'createdAt') {
      if (typeof filter.value !== 'string')
        throw new LocalizedError('collaborationEnterAValidDateAndTime');
      let date: Temporal.Instant;
      try {
        date = Temporal.Instant.from(filter.value);
      } catch {
        throw new LocalizedError('collaborationEnterAValidDateAndTime');
      }
      if (filter.op === 'gte' && (!since || Temporal.Instant.compare(date, since) > 0))
        since = date;
      if (filter.op === 'lte' && (!until || Temporal.Instant.compare(date, until) < 0))
        until = date;
      continue;
    }
    let parameter: string;
    let value: string;
    if (filter.field === 'author') {
      const author = z
        .object({ objectKey: z.literal('User'), recordId: z.string().uuid() })
        .strict()
        .safeParse(filter.value);
      if (!author.success) throw new LocalizedError('collaborationSelectAnAvailableUser');
      parameter = 'author_id';
      value = author.data.recordId;
    } else {
      if (
        typeof filter.value !== 'string' ||
        !enumOptions(field.config).some((option) => option.key === filter.value)
      )
        throw new LocalizedError('collaborationSelectAnAvailableFilterValue');
      parameter = filter.field === 'field' ? 'field' : 'event_type';
      value = filter.value;
    }
    if (criteria[parameter] && criteria[parameter] !== value)
      throw new LocalizedError('collaborationChooseOneValueForValue1', {
        value1: metadata.labels?.[filter.field] ?? filter.field,
      });
    criteria[parameter] = value;
  }
  if (since && until && Temporal.Instant.compare(since, until) > 0)
    throw new LocalizedError('collaborationTheStartDateMustBeOnOr');
  if (since) criteria['since'] = since.toString();
  if (until) criteria['until'] = until.toString();
  return criteria;
}
