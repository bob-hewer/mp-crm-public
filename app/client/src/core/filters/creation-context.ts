import { translateUi } from '@core/i18n/ui-text';
import { ApiError } from '@core/http/errors';
import type { Filter, RecordValues } from '@core/records/contracts';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import { relationReferences, relationValue } from '@core/relations/relation-values';
import { editableFields } from '@core/forms/editable-fields';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { systemOptionLabel } from '@core/i18n/option-labels';
import { sameValue } from '@core/records/value-equality';
import type { RelationsApi } from '@core/relations/relations-api';

type Domain = Map<string, unknown[]>;
export interface CreationChoice {
  label: string;
  value: unknown;
}
export type CreationChoices = Record<string, CreationChoice[]>;
function distinct(values: unknown[]) {
  return values.filter((v, i) => !values.slice(0, i).some((a) => sameValue(v, a)));
}
function literal(value: unknown): boolean {
  return (
    value === null ||
    ['string', 'number', 'boolean'].includes(typeof value) ||
    (!!value &&
      typeof value === 'object' &&
      'objectKey' in value &&
      typeof value.objectKey === 'string' &&
      'recordId' in value &&
      typeof value.recordId === 'string')
  );
}
function combineMembership(left: unknown[], right: unknown[]): unknown[] {
  return distinct(
    left.flatMap((a) =>
      right.map((b) =>
        distinct([...(Array.isArray(a) ? a : [a]), ...(Array.isArray(b) ? b : [b])]),
      ),
    ),
  );
}
function domains(filter: Filter, many: Set<string>): Domain {
  if ('logic' in filter) {
    const groups = filter.filters.map((item) => domains(item, many));
    if (!groups.length) return new Map();
    if (filter.logic === 'or') {
      const shared = new Map<string, unknown[]>();
      for (const key of groups[0]!.keys())
        if (groups.every((group) => group.has(key)))
          shared.set(key, distinct(groups.flatMap((group) => group.get(key)!)));
      return shared;
    }
    const result: Domain = new Map();
    for (const group of groups)
      for (const [key, options] of group) {
        const prior = result.get(key);
        result.set(
          key,
          prior
            ? many.has(key)
              ? combineMembership(prior, options)
              : prior.filter((v) => options.some((o) => sameValue(o, v)))
            : options,
        );
      }
    return result;
  }
  const options =
    filter.op === 'eq' || filter.op === 'has'
      ? [filter.value]
      : filter.op === 'in' && Array.isArray(filter.value)
        ? filter.value
        : undefined;
  return options && options.every(literal)
    ? new Map([
        [filter.field, distinct(many.has(filter.field) ? options.map((v) => [v]) : options)],
      ])
    : new Map();
}
export async function creationChoices(
  metadata: ObjectDescriptor,
  filters: Filter[],
  api: Pick<RelationsApi, 'draftCandidates'> | undefined,
  signal?: AbortSignal,
): Promise<CreationChoices> {
  const many = new Set(
    metadata.relations.filter((r) => r.cardinality === 'many').map((r) => r.field),
  );
  const available = domains({ logic: 'and', filters }, many);
  const results: CreationChoices = {};
  for (const field of editableFields(metadata, 'create')) {
    const options = available.get(field.key);
    if (!options || !field.api.read) continue;
    const relation = metadata.relations.find((r) => r.field === field.key);
    if (relation) {
      if (!api) throw new Error(translateUi('filtersRelatedRecordSelectionIsUnavailable'));
      results[field.key] = await relationChoices(metadata.key, relation, options, api, signal);
    } else {
      const labels = enumOptions(field.config);
      results[field.key] = options.map((value) => {
        const option = labels.find((item) => item.key === value);
        return {
          value,
          label: option
            ? systemOptionLabel(metadata.key, field.key, option.key, option.label)
            : value === null
              ? translateUi('filtersNoValue')
              : String(value),
        };
      });
    }
  }
  return results;
}
async function relationChoices(
  objectKey: string,
  relation: RelationDescriptor,
  options: unknown[],
  api: Pick<RelationsApi, 'draftCandidates'>,
  signal?: AbortSignal,
) {
  const refs = options.flatMap((value) => relationReferences(value, relation));
  const choices: CreationChoice[] = [];
  const labels = new Map<string, string>();
  if (options.includes(null)) choices.push({ label: translateUi('filtersNoValue'), value: null });
  for (const target of relation.relatedObjects) {
    const ids = [...new Set(refs.filter((r) => r.objectKey === target).map((r) => r.recordId))];
    for (let start = 0; start < ids.length; start += 100) {
      const page = await api
        .draftCandidates(
          objectKey,
          relation.field,
          target,
          { offset: 0, limit: 100 },
          signal,
          [],
          [],
          ids.slice(start, start + 100),
        )
        .catch((error: unknown) => {
          if (error instanceof ApiError && [403, 404].includes(error.status)) return { items: [] };
          throw error;
        });
      for (const row of page.items) {
        if (!row.referenceLabel || row.referenceReadable === false) continue;
        labels.set(target + '/' + row.id, row.referenceLabel);
      }
    }
  }
  for (const value of options) {
    const selected = relationReferences(value, relation);
    const names = selected.map((r) => labels.get(r.objectKey + '/' + r.recordId));
    if (selected.length && names.every((name) => name !== undefined))
      choices.push({ value: relationValue(selected, relation), label: names.join(', ') });
  }
  return choices;
}
export function creationDefaults(choices: CreationChoices): RecordValues {
  return Object.fromEntries(
    Object.entries(choices)
      .filter(([, options]) => options.length === 1)
      .map(([key, options]) => [key, options[0]!.value]),
  );
}
type Condition = Extract<Filter, { field: string }>;
function matchesTree(
  filter: Filter,
  match: (leaf: Condition) => boolean | undefined,
): boolean | undefined {
  if (!('logic' in filter)) return match(filter);
  const children = filter.filters.map((item) => matchesTree(item, match));
  if (filter.logic === 'and')
    return children.includes(false) ? false : children.every((r) => r === true) ? true : undefined;
  return children.includes(true) ? true : children.every((r) => r === false) ? false : undefined;
}
export function violatesFiniteFilter(
  metadata: ObjectDescriptor,
  filters: Filter[],
  values: RecordValues,
): boolean {
  const editable = new Set(editableFields(metadata, 'create').map((f) => f.key));
  return filters.some(
    (filter) =>
      matchesTree(filter, (leaf) => {
        if (
          !editable.has(leaf.field) ||
          !['eq', 'in', 'has'].includes(leaf.op) ||
          !('value' in leaf)
        )
          return undefined;
        const options = leaf.op === 'in' && Array.isArray(leaf.value) ? leaf.value : [leaf.value];
        if (!options.every(literal)) return undefined;
        const relation = metadata.relations.find((r) => r.field === leaf.field);
        const actual = values[leaf.field] ?? null;
        if (!relation) return options.some((option) => sameValue(actual, option));
        const refs = relationReferences(actual, relation);
        return options.some((option) =>
          option === null
            ? refs.length === 0
            : relationReferences(option, relation).some((candidate) =>
                refs.some((ref) => sameValue(candidate, ref)),
              ),
        );
      }) === false,
  );
}
export function outsideTextFilter(filters: Filter[], values: RecordValues): boolean {
  return filters.some(
    (filter) =>
      matchesTree(filter, (leaf) => {
        if (!('value' in leaf) || typeof leaf.value !== 'string') return undefined;
        const actual = values[leaf.field];
        if (actual != null && typeof actual !== 'string') return undefined;
        const text = (actual ?? '').toLowerCase();
        const expected = leaf.value.toLowerCase();
        switch (leaf.op) {
          case 'contains':
            return text.includes(expected);
          case 'not_contains':
            return !text.includes(expected);
          case 'starts_with':
            return text.startsWith(expected);
          case 'not_starts_with':
            return !text.startsWith(expected);
          case 'ends_with':
            return text.endsWith(expected);
          case 'not_ends_with':
            return !text.endsWith(expected);
          default:
            return undefined;
        }
      }) === false,
  );
}
