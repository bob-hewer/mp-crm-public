import { translateUi } from '@core/i18n/ui-text';
import type { FieldDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import { fieldReferenceTarget } from '@core/metadata/field-reference';
import program from './predicate-program.json';
export interface ConditionSourceField {
  value: string;
  objectKey?: string;
  scope?: 'owner';
  label: string;
  type?: string;
}
export interface ValidationSubjectChoice {
  value: string;
  tokenLabel?: string;
  label: string;
  scope: string;
  field: FieldDescriptor;
}
export interface ConditionMetadata {
  subjectPicker?: { scope: string; choices: ValidationSubjectChoice[] };
  key: string;
  fields: FieldDescriptor[];
  relations: RelationDescriptor[];
  labels?: Readonly<Record<string, string>>;
  collections?: readonly string[];
  /** Virtual references use authorised labels rather than a model relation endpoint. */
  referenceCandidates?: Readonly<Record<string, 'labels'>>;
  filterCapabilities?: {
    logicalOperators?: readonly ('and' | 'or')[];
    maxDepth?: number;
    dynamicValues?: boolean;
    localFieldsOnly?: boolean;
    versionedExpressions?: boolean;
    /** Validation operands refer to the current snapshot and can traverse a single to-one link. */
    recordValidation?: boolean;
    ownerOperands?: boolean;
    defaultExpressionVersion?: 2;
  };
}
/** A query must be able to find an invalid legacy value without rewriting its literal. */
export function conditionValueField(field: FieldDescriptor): FieldDescriptor {
  const type = (
    {
      uuid: 'short_text',
      auto_number: 'short_text',
      email: 'short_text',
      phone: 'short_text',
      multi_email: 'string_array',
      multi_phone: 'string_array',
    } as Record<string, string>
  )[field.resultType];
  return type
    ? { ...field, type, resultType: type, computed: false, required: false, config: {} }
    : field;
}
/** Input/type projection only: envelope identities never become hydrated model relations. */
export function conditionRelation(
  metadata: ConditionMetadata,
  field: FieldDescriptor,
): RelationDescriptor | undefined {
  const existing = metadata.relations.find((relation) => relation.field === field.key);
  if (existing) return existing;
  const target = fieldReferenceTarget(field);
  return target
    ? {
        sourceObject: metadata.key,
        key: field.key,
        field: field.key,
        kind: 'many_to_one',
        direction: 'forward',
        relatedObjects: [target],
        cardinality: 'one',
      }
    : undefined;
}
/** Field extensions register condition semantics alongside their runtime handler. */
export interface ConditionType {
  family: string;
  operators?: readonly string[];
  collection?: boolean;
  elementType?: string;
  accepts: readonly string[];
  labels?: Readonly<Record<string, string>>;
}
export class ConditionTypes {
  private readonly types = new Map<string, ConditionType>();
  register(type: string, adapter: ConditionType): this {
    if (this.types.has(type)) throw new Error(`Condition type already registered: ${type}`);
    this.types.set(type, adapter);
    return this;
  }
  get(type: string): ConditionType | undefined {
    return this.types.get(type);
  }
  compatible(target: string, source: string, collection = false): boolean {
    const left = this.get(target);
    const right = this.get(source);
    if (!left || !right) return false;
    const sourceFamily =
      collection && right.collection ? this.get(right.elementType ?? '')?.family : right.family;
    return Boolean(sourceFamily && left.accepts.includes(sourceFamily));
  }
}
export function createConditionTypes(): ConditionTypes {
  const types = new ConditionTypes();
  for (const [type, entry] of Object.entries(program.fields)) {
    if (!('family' in entry)) continue;
    const elementType = 'elementType' in entry ? entry.elementType : undefined;
    types.register(type, {
      family: entry.family,
      accepts: entry.accepts,
      operators: entry.operators,
      ...(elementType ? { elementType, collection: true } : {}),
      ...(['date', 'datetime'].includes(type)
        ? {
            labels: {
              lt: translateUi('filtersBefore'),
              lte: translateUi('filtersOnOrBefore'),
              gt: translateUi('filtersAfter'),
              gte: translateUi('filtersOnOrAfter'),
            },
          }
        : {}),
    });
  }
  return types;
}
export const conditionTypes = createConditionTypes();
export function conditionOperatorLabel(type: string, operator: string): string {
  return (
    conditionTypes.get(type)?.labels?.[operator] ??
    {
      eq: translateUi('equals'),
      ne: translateUi('filterNotEqual'),
      lt: translateUi('filterLess'),
      lte: translateUi('filterLessEqual'),
      gt: translateUi('filterGreater'),
      gte: translateUi('filterGreaterEqual'),
      contains: translateUi('filterContains'),
      not_contains: translateUi('filterNotContains'),
      starts_with: translateUi('filterStartsWith'),
      not_starts_with: translateUi('filtersDoesNotStartWith'),
      ends_with: translateUi('filterEndsWith'),
      not_ends_with: translateUi('filtersDoesNotEndWith'),
      in: translateUi('filtersOneOf'),
      not_in: translateUi('filtersNotOneOf'),
      has: translateUi('filtersContainsRecord'),
      not_has: translateUi('filtersDoesNotContainRecord'),
      has_task_resource: translateUi('filtersUsesResource'),
      not_has_task_resource: translateUi('filtersDoesNotUseResource'),
      is_null: translateUi('filterEmpty'),
      is_not_null: translateUi('filterNotEmpty'),
    }[operator] ??
    operator
  );
}

export function conditionOperators(type: string): string[] {
  const adapter = conditionTypes.get(type);
  return [...(adapter?.operators ?? [])];
}

export type TextConditionOperator =
  'contains' | 'not_contains' | 'starts_with' | 'not_starts_with' | 'ends_with' | 'not_ends_with';
export function isTextConditionOperator(operator: string): operator is TextConditionOperator {
  return [
    'contains',
    'not_contains',
    'starts_with',
    'not_starts_with',
    'ends_with',
    'not_ends_with',
  ].includes(operator);
}
