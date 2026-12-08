import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { FieldRuntime } from '@core/fields/contracts';
import { FieldInputError } from '@core/fields/contracts';
import type { RecordValues } from '@core/records/contracts';
import { sameValue } from '@core/records/value-equality';
import { fieldRuleState, invalidRuleValue } from '@core/filters/field-rules';
import { calendarFieldKeys } from '@core/presentation/calendar/event-projection';
import { booleanNullable } from '@core/fields/handlers/boolean-handler';
export type DraftInput = string | boolean;
/** Raw nested input travels with the field session, independently of its committed value. */
export interface ControlDraft {
  input: DraftInput;
  invalid: boolean;
  addition?: DraftInput;
  rows?: Record<string, DraftInput>;
  search?: string;
  relationRow?: string;
  target?: string;
}
export interface DraftEntry {
  input: DraftInput;
  state: 'value' | 'null';
  sourceType?: string;
  controls?: ControlDraft;
}
export const draftFieldType = (field: FieldDescriptor) => `${field.type}:${field.resultType}`;
export interface DraftIssue {
  field: string;
  code: string;
}
export interface DraftResult {
  values: RecordValues;
  issues: DraftIssue[];
}
export const requiredFieldError = 'required';
const collections = new Set([
  'string_array',
  'multi_enum',
  'multi_url',
  'multi_email',
  'multi_phone',
  'relation_many',
  'attachments',
]);
export function draftValue(
  field: FieldDescriptor,
  entry: DraftEntry,
  runtime: FieldRuntime,
  timeZone: string,
  locale: string,
  required = field.required,
): unknown {
  if (required !== field.required) field = { ...field, required };
  if (entry.sourceType !== undefined && entry.sourceType !== draftFieldType(field))
    throw new FieldInputError('draftFieldChanged');
  if (entry.controls?.invalid) throw new FieldInputError('invalidValue');
  const input = entry.controls?.input ?? entry.input;
  const preserveEmpty = field.type === 'long_text' && field.config['preserveEmpty'] === true;
  const empty = entry.state === 'null' || (input === '' && (field.required || !preserveEmpty));
  const value = empty
    ? collections.has(field.type)
      ? []
      : null
    : ['relation', 'relation_many'].includes(field.type)
      ? (JSON.parse(String(input)) as unknown)
      : runtime.resolve(field).handler.fromInput(input, { field, timeZone, locale });
  if (
    (field.required || (field.resultType === 'boolean' && !booleanNullable(field))) &&
    (value === null ||
      (field.type === 'relation_many' && Array.isArray(value) && value.length === 0))
  )
    throw new FieldInputError(requiredFieldError);
  return value;
}

/** Omitted PATCH keys preserve values; empty scalar input is a clear command. */
export function compileDraft(
  descriptor: ObjectDescriptor,
  entries: Readonly<Record<string, DraftEntry>>,
  original: RecordValues | undefined,
  runtime: FieldRuntime,
  timeZone: string,
  locale: string,
  validation: 'changes' | 'form' | 'preview' = 'changes',
): DraftResult {
  const values: RecordValues = {};
  const parsed: RecordValues = {};
  const issues: DraftIssue[] = [];
  const fieldsByKey = new Map(descriptor.fields.map((field) => [field.key, field]));
  const schema = original ? descriptor.valuesSchemas.patch : descriptor.valuesSchemas.create;
  for (const [key, entry] of Object.entries(entries)) {
    const field = fieldsByKey.get(key);
    if (
      !field ||
      !Object.hasOwn(schema.properties, key) ||
      !(
        field.editability === 'editable' ||
        (field.editability === 'read_only' && field.rules?.editable) ||
        (!original && field.editability === 'read_only_after_create')
      ) ||
      field.computed
    ) {
      issues.push({ field: key, code: 'notEditable' });
      continue;
    }
    try {
      const next = draftValue(
        field,
        entry,
        runtime,
        timeZone,
        locale,
        field.rules?.required ? false : field.required,
      );
      parsed[key] = next;
      if (!original || !Object.hasOwn(original, key) || !sameValue(next, original[key]))
        values[key] = next;
    } catch (error) {
      issues.push({
        field: key,
        code: error instanceof FieldInputError ? error.key : 'invalidValue',
      });
    }
  }
  // Preserve explicit calendar intent even when a driver returns to its baseline.
  // For example: leaving all-day, then choosing midnight instead of startHour.
  const calendarKeys = calendarFieldKeys(descriptor);
  if (calendarKeys.some((key) => Object.hasOwn(values, key))) {
    for (const key of calendarKeys) {
      if (Object.hasOwn(parsed, key)) values[key] = parsed[key];
    }
  }
  if (validation === 'form' && original) {
    for (const field of descriptor.fields) {
      if (
        !field.required ||
        field.rules?.required ||
        field.computed ||
        field.editability !== 'editable' ||
        !Object.hasOwn(schema.properties, field.key) ||
        Object.hasOwn(entries, field.key) ||
        ['relation', 'relation_many'].includes(field.type)
      )
        continue;
      if (
        original[field.key] === null ||
        original[field.key] === undefined ||
        original[field.key] === ''
      )
        issues.push({ field: field.key, code: 'required' });
    }
  }
  if (!original && validation !== 'preview')
    for (const key of schema.required) {
      if (!Object.hasOwn(values, key) && !issues.some((issue) => issue.field === key))
        issues.push({ field: key, code: 'required' });
    }
  if (validation !== 'preview') {
    const finalValues = {
      ...(!original
        ? Object.fromEntries(
            descriptor.fields.map((field) => [field.key, field.valueSchema?.default]),
          )
        : original),
      ...values,
      ...Object.fromEntries(issues.map((issue) => [issue.field, invalidRuleValue])),
    };
    for (const field of descriptor.fields) {
      if (
        field.computed ||
        !Object.hasOwn(schema.properties, field.key) ||
        issues.some((issue) => issue.field === field.key)
      )
        continue;
      const state = fieldRuleState(field, finalValues, descriptor.fields);
      if (Object.hasOwn(values, field.key) && !state.editable)
        issues.push({ field: field.key, code: 'notEditable' });
      const value = finalValues[field.key];
      if (
        field.rules?.required &&
        state.required &&
        // Unloaded links on a PATCH belong to the server's transaction snapshot.
        !(
          original &&
          ['relation', 'relation_many'].includes(field.type) &&
          !Object.hasOwn(finalValues, field.key)
        ) &&
        (value === null ||
          value === undefined ||
          value === '' ||
          (field.type === 'relation_many' && Array.isArray(value) && value.length === 0))
      )
        issues.push({ field: field.key, code: 'required' });
    }
  }
  return { values, issues };
}
export function inputEntry(
  field: FieldDescriptor,
  value: unknown,
  runtime: FieldRuntime,
  timeZone: string,
  locale: string,
): DraftEntry {
  return {
    input: ['relation', 'relation_many'].includes(field.type)
      ? JSON.stringify(value ?? (field.type === 'relation_many' ? [] : null))
      : value === null || value === undefined
        ? ''
        : runtime.resolve(field).handler.toInput(value, { field, timeZone, locale }),
    state: value === null ? 'null' : 'value',
  };
}
