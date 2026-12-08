import { LocalizedError } from '@core/i18n/localized-error';
import { conditionValueField, isTextConditionOperator } from './condition-types';
import type { FieldRuntime } from '@core/fields/contracts';
import type { ConditionMetadata } from './condition-types';
import type { Filter } from '@core/records/contracts';
import { z } from 'zod';
import type { DynamicValue } from './dynamic-value';
import { expressionProgramText, type ExpressionSource } from '@core/formulas/expression-source';
import type { FieldDescriptor } from '@core/metadata/contracts';

export interface FilterDraft<TBinding = never> {
  id: string;
  field: string;
  left?: { $expr: ExpressionSource };
  op:
    | 'has'
    | 'not_has'
    | 'has_task_resource'
    | 'not_has_task_resource'
    | 'eq'
    | 'ne'
    | 'lt'
    | 'lte'
    | 'gt'
    | 'gte'
    | 'contains'
    | 'not_contains'
    | 'starts_with'
    | 'not_starts_with'
    | 'ends_with'
    | 'not_ends_with'
    | 'in'
    | 'not_in'
    | 'is_null'
    | 'is_not_null';
  input: string | boolean;
  sourceField?: string;
  dynamic?: DynamicValue;
  binding?: TBinding;
}

export interface FilterValueSlot<TBinding = never> {
  row: FilterDraft<TBinding>;
  field: FieldDescriptor;
  metadata: ConditionMetadata;
  update: (row: FilterDraft<TBinding>) => void;
}

function parseConditionInput(input: FilterDraft['input']): unknown {
  try {
    return JSON.parse(String(input));
  } catch {
    throw new LocalizedError('filtersInvalidConditionValue');
  }
}

export function compileFilters<TBinding = never>(
  rows: readonly FilterDraft<TBinding>[],
  metadata: ConditionMetadata,
  runtime: FieldRuntime,
  timeZone: string,
  locale: string,
  bindingParser?: (value: unknown) => TBinding | undefined,
): Filter<TBinding>[] {
  if (rows.length > 20) throw new LocalizedError('collaborationUpTo20ConditionsAreAllowed');
  return rows.map((row) => {
    const field = metadata.fields.find((field) => field.key === row.field);
    if (!field) throw new LocalizedError('filtersFieldUnavailable');
    if (!field.filterOperators.includes(row.op))
      throw new LocalizedError('filtersConditionUnsupported');
    if (
      metadata.filterCapabilities?.dynamicValues === false &&
      (row.dynamic || row.sourceField || row.binding !== undefined)
    )
      throw new LocalizedError('filtersThisFilterSupportsExplicitlySelectedValuesOnly');
    if (row.op === 'is_null' || row.op === 'is_not_null') {
      return { field: row.field, op: row.op };
    }
    if (row.binding !== undefined) {
      const binding = bindingParser?.(row.binding);
      if (binding === undefined) throw new LocalizedError('filtersInvalidSubstitutionInCondition');
      return { field: row.field, op: row.op, value: binding };
    }
    if (row.dynamic) {
      if ('$expr' in row.dynamic && !expressionProgramText(row.dynamic.$expr).trim())
        throw new LocalizedError('filtersInvalidSubstitutionInCondition');
      return { field: row.field, op: row.op, value: row.dynamic };
    }
    if (metadata.relations.some((value) => value.field === field.key)) {
      const referenceSchema = z
        .object({ objectKey: z.string(), recordId: z.string().uuid() })
        .strict();
      const relation = metadata.relations.find((value) => value.field === field.key);
      const raw = parseConditionInput(row.input);
      const multiple = row.op === 'in' || row.op === 'not_in';
      const parsed = z
        .array(referenceSchema)
        .max(100)
        .safeParse(multiple ? raw : [raw]);
      if (!parsed.success) throw new LocalizedError('filtersInvalidConditionValue');
      const references = parsed.data;
      if (references.some((value) => !relation?.relatedObjects.includes(value.objectKey)))
        throw new LocalizedError('filtersUnavailableRelatedRecordType');
      if (row.op === 'in' || row.op === 'not_in')
        return { field: row.field, op: row.op, value: references };
      if (
        !['eq', 'ne', 'has', 'not_has', 'has_task_resource', 'not_has_task_resource'].includes(
          row.op,
        )
      )
        throw new LocalizedError('filtersConditionUnsupported');
      return {
        field: row.field,
        op: row.op as
          'eq' | 'ne' | 'has' | 'not_has' | 'has_task_resource' | 'not_has_task_resource',
        value: references[0]!,
      };
    }
    if (isTextConditionOperator(row.op)) {
      const value = String(row.input);
      if (!value) throw new LocalizedError('filtersEnterSearchText');
      return { field: row.field, op: row.op, value };
    }
    if (row.sourceField && ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'].includes(row.op))
      return { field: row.field, op: row.op as 'eq', value: { $field: row.sourceField } };
    const inputField = conditionValueField(field);
    const handler = runtime.resolve(inputField).handler;
    const context = { field: inputField, timeZone, locale };
    if (
      row.op === 'eq' ||
      row.op === 'ne' ||
      row.op === 'lt' ||
      row.op === 'lte' ||
      row.op === 'gt' ||
      row.op === 'gte'
    ) {
      return { field: row.field, op: row.op, value: handler.fromInput(row.input, context) };
    }
    if (row.op !== 'in' && row.op !== 'not_in')
      throw new LocalizedError('filtersConditionUnsupported');
    const raw = parseConditionInput(row.input);
    if (!Array.isArray(raw)) throw new LocalizedError('filtersInvalidConditionValue');
    const operator = row.op;
    return {
      field: row.field,
      op: operator,
      value: raw.map((item: unknown) => {
        if (item === null) return null;
        const serialized = handler.toInput(item, context);
        return handler.fromInput(serialized, context);
      }),
    };
  });
}

export function initialConditionField(metadata: ConditionMetadata): FieldDescriptor | undefined {
  const picker = metadata.subjectPicker;
  return picker
    ? picker.choices.find((item) => item.scope === picker.scope)?.field
    : metadata.fields.find((field) => field.filterOperators.length);
}
export function newFilterRow(field: FieldDescriptor): FilterDraft {
  return {
    id: crypto.randomUUID(),
    field: field.key,
    op: initialFilterOperator(field.filterOperators),
    input: field.resultType === 'boolean' ? false : '',
  };
}
export function initialFilterOperator(operators: readonly string[]): FilterDraft['op'] {
  return (
    operators.includes('has') ? 'has' : operators.includes('eq') ? 'eq' : operators[0]
  ) as FilterDraft['op'];
}
