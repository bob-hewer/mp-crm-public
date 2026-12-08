import { compileLocalExpression, FormulaDate } from '@core/formulas/local-expression';
import { FormulaNumber } from '@core/formulas/formula-number';
import { expressionProgramText, versionedExpressionSource } from '@core/formulas/expression-source';
import { translateUi } from '@core/i18n/ui-text';
import { z } from 'zod';
import type { Filter } from '@core/records/contracts';
import { bindingError } from '@core/formulas/binding-expression';
import { supportsVersionedCondition, versionedConditionTypes } from './dynamic-value';
import { conditionTypes, isTextConditionOperator } from './condition-types';
import program from './predicate-program.json';
import { compileValuePredicate, evaluateGroup } from './value-predicate';
import { compareDecimals } from '@core/fields/decimal-order';
import { safeWebUrl } from '@core/fields/handlers/url-handler';

export const fieldRuleKeys = ['required', 'visible', 'editable'] as const;
export type FieldRuleKey = (typeof fieldRuleKeys)[number];
export type FieldRules = Partial<Record<FieldRuleKey, Filter[]>>;
export const invalidRuleValue = Symbol('invalid field input');
const sourceTypes = new Set(
  Object.entries(program.fields)
    .filter(([, type]) => type.ruleSource)
    .map(([key]) => key),
);
export interface RuleField {
  key: string;
  type: string;
  computed?: boolean;
  required?: boolean;
  hidden?: boolean;
  editability?: string;
  config?: Record<string, unknown>;
  rules?: FieldRules;
  rulesUnavailable?: FieldRuleKey[];
}
const field = z.string().regex(/^[a-z][A-Za-z0-9]{0,62}$/);
const literal = z.union([z.string(), z.number().finite(), z.boolean()]);
const leftExpression = z
  .object({ $expr: z.union([z.string().min(1).max(4096), versionedExpressionSource]) })
  .strict();
const dynamic = z.union([z.object({ $field: field }).strict(), leftExpression]);
const nodeSchema: z.ZodType<Filter> = z.lazy(() =>
  z.union([
    z
      .object({ logic: z.enum(['and', 'or']), filters: z.array(nodeSchema).min(1).max(20) })
      .strict(),
    z
      .object({ field, left: leftExpression.optional(), op: z.enum(['is_null', 'is_not_null']) })
      .strict(),
    z
      .object({
        field,
        left: leftExpression.optional(),
        op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']),
        value: z.union([literal, dynamic]),
      })
      .strict(),
    z
      .object({
        field,
        left: leftExpression.optional(),
        op: z.enum(['in', 'not_in']),
        value: z.union([z.array(literal).max(100), dynamic]),
      })
      .strict(),
    z
      .object({
        field,
        left: leftExpression.optional(),
        op: z.enum([
          'contains',
          'not_contains',
          'starts_with',
          'not_starts_with',
          'ends_with',
          'not_ends_with',
        ]),
        value: z.union([z.string().min(1).max(500), dynamic]),
      })
      .strict(),
  ]),
);
export const fieldRuleConditionsSchema = z
  .array(nodeSchema)
  .min(1)
  .max(20)
  .superRefine((nodes, context) => {
    let leaves = 0;
    function visit(items: Filter[], depth: number) {
      for (const item of items) {
        if ('logic' in item) {
          if (depth >= 4) context.addIssue({ code: 'custom', message: 'Maximum group depth is 4' });
          visit(item.filters, depth + 1);
        } else leaves++;
      }
    }
    visit(nodes, 0);
    if (leaves > 20) context.addIssue({ code: 'custom', message: 'Maximum condition count is 20' });
  });
export const fieldRulesSchema = z
  .object({
    required: fieldRuleConditionsSchema.optional(),
    visible: fieldRuleConditionsSchema.optional(),
    editable: fieldRuleConditionsSchema.optional(),
  })
  .strict();

export function fieldRuleSource(field: RuleField): boolean {
  return !field.computed && sourceTypes.has(field.type);
}
type Scalar = string | boolean | bigint | null;
const decimal = /^-?(\d+)(?:\.(\d+))?$/;
function typedValue(field: RuleField, value: unknown): Scalar | undefined {
  if (value === invalidRuleValue) return undefined;
  if (value === null || value === undefined) return null;
  if (
    value === '' &&
    !(
      field.type === 'long_text' &&
      field.config?.['preserveEmpty'] === true &&
      (!field.required || field.rules?.required)
    )
  )
    return null;
  switch (field.type) {
    case 'integer':
    case 'duration':
      return typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : undefined;
    case 'decimal':
    case 'currency': {
      if (typeof value !== 'string') return undefined;
      const parts = decimal.exec(value);
      if (!parts) return undefined;
      const integral = parts[1]!;
      if (field.type === 'currency' && integral.length > 1 && integral.startsWith('0'))
        return undefined;
      const scale = parts[2]?.length ?? 0;
      const precision = field.config?.['precision'];
      if (
        integral.replace(/^0+/, '').length > 131_072 ||
        scale > 16_383 ||
        (typeof precision === 'number' && scale > precision)
      )
        return undefined;
      return value;
    }
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    case 'url':
      return safeWebUrl(value);
    case 'date': {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
      if (value.startsWith('0000')) return undefined;
      const timestamp = Date.parse(`${value}T00:00:00Z`);
      return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
        ? value
        : undefined;
    }
    case 'datetime': {
      if (typeof value !== 'string') return undefined;
      const parts =
        /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
      if (!parts || typedValue({ key: field.key, type: 'date' }, parts[1]) === undefined)
        return undefined;
      const clock = value.slice(11, 19).split(':').map(Number);
      if (clock[0]! > 23 || clock[1]! > 59 || clock[2]! > 59) return undefined;
      if (
        parts[3] !== 'Z' &&
        (Number(parts[3]!.slice(1, 3)) > 23 || Number(parts[3]!.slice(4)) > 59)
      )
        return undefined;
      const timestamp = Date.parse(value);
      return Number.isFinite(timestamp)
        ? BigInt(timestamp) * 1000n + BigInt((parts[2] ?? '').padEnd(6, '0').slice(3, 6))
        : undefined;
    }
    default:
      return typeof value === 'string' ? value : undefined;
  }
}
function compare(
  field: RuleField,
  left: Exclude<Scalar, null>,
  right: Exclude<Scalar, null>,
): number {
  if (field.type === 'decimal' || field.type === 'currency') {
    return compareDecimals(String(left), String(right));
  }
  return left < right ? -1 : left > right ? 1 : 0;
}
function predicateNumber(value: unknown): FormulaNumber | null {
  if (value === null || value instanceof FormulaNumber) return value;
  if (typeof value === 'string' || typeof value === 'bigint' || typeof value === 'number')
    return FormulaNumber.parse(value);
  throw new TypeError('Invalid numeric operand');
}

function dynamicRule(
  value: unknown,
  fields: readonly RuleField[],
  target: RuleField,
  operator: string,
  side: 'left' | 'right' = 'right',
) {
  const operand = dynamic.safeParse(value);
  if (!operand.success) return;
  const raw = operand.data;
  const source =
    '$expr' in raw ? expressionProgramText(raw.$expr) : 'currentRecord.values.' + raw.$field;
  const strict = '$expr' in raw && typeof raw.$expr !== 'string';
  const expression = compileLocalExpression(source, 'condition', strict);
  const sources = new Map(fields.filter(fieldRuleSource).map((field) => [field.key, field]));
  const membership = side === 'right' && ['in', 'not_in'].includes(operator);
  if (
    strict &&
    (!supportsVersionedCondition(target.type, operator) ||
      [...expression.keys].some(
        (key) => !versionedConditionTypes.has(sources.get(key)?.type ?? ''),
      ))
  )
    throw new Error(translateUi('filtersVersionedOperationUnavailable'));
  if ('$field' in raw) {
    const source = sources.get(raw.$field);
    if (
      !source ||
      membership !== Boolean(conditionTypes.get(source.type)?.collection) ||
      !conditionTypes.compatible(target.type, source.type, membership)
    )
      throw new Error(translateUi('filtersInvalidConditionValue'));
  } else {
    const options = Array.from(sources.values(), (field) => ({
      value: 'currentRecord.values.' + field.key,
      label: field.key,
      type: { kind: field.type },
    }));
    const error = bindingError(raw, options, { kind: target.type, many: membership });
    if (error) throw new Error(error);
  }
  for (const key of expression.keys)
    if (!sources.has(key)) throw new Error(translateUi('filtersInvalidConditionValue'));
  return (values: Readonly<Record<string, unknown>>) =>
    expression.evaluate((key) => {
      const source = sources.get(key)!;
      const value = typedValue(source, values[key]);
      if (value === undefined) throw new TypeError('Invalid draft');
      if (value === null) return null;
      if (['integer', 'duration', 'currency', 'decimal'].includes(source.type))
        return FormulaNumber.parse(String(value));
      if (source.type === 'date' || source.type === 'datetime')
        return new FormulaDate(String(values[key]), source.type);
      return typeof value === 'bigint' ? String(value) : value;
    });
}
export function validateFieldRule(raw: unknown, fields: readonly RuleField[]): Filter[] {
  const nodes = fieldRuleConditionsSchema.parse(raw);
  function visit(items: Filter[]) {
    for (const item of items) {
      if ('logic' in item) {
        visit(item.filters);
        continue;
      }
      const source = fields.find((candidate) => candidate.key === item.field);
      const catalog: Readonly<Record<string, { literalOperators: readonly string[] }>> =
        program.fields;
      if (
        !source ||
        !fieldRuleSource(source) ||
        !catalog[source.type]?.literalOperators.includes(item.op)
      )
        throw new Error(translateUi('filtersTheConditionMustReferenceAnAvailableOrdinary'));
      if (item.left) dynamicRule(item.left, fields, source, item.op, 'left');
      if (!('value' in item)) continue;
      if (dynamicRule(item.value, fields, source, item.op) || isTextConditionOperator(item.op))
        continue;
      for (const value of Array.isArray(item.value) ? item.value : [item.value]) {
        const decoded = typedValue(source, value);
        if (decoded === undefined || decoded === null)
          throw new Error(translateUi('filtersInvalidConditionValue'));
      }
    }
  }
  visit(nodes);
  return nodes;
}
type RuleEvaluator = (values: Readonly<Record<string, unknown>>) => boolean | undefined;
type PredicateEvaluator = (values: Readonly<Record<string, unknown>>) => boolean | null | undefined;
const compiledRules = new WeakMap<readonly RuleField[], WeakMap<object, RuleEvaluator>>();

/** Published descriptor/rule identities change with model or policy publication. */
export function compileFieldRule(raw: unknown, fields: readonly RuleField[]): RuleEvaluator {
  const definitions = compiledRules.get(fields) ?? new WeakMap<object, RuleEvaluator>();
  compiledRules.set(fields, definitions);
  const identity = raw && typeof raw === 'object' ? raw : undefined;
  const existing = identity && definitions.get(identity);
  if (existing) return existing;
  let evaluate: RuleEvaluator;
  try {
    const nodes = validateFieldRule(raw, fields);
    const sources = new Map(fields.map((field) => [field.key, field]));
    const group = (items: Filter[], logic: 'and' | 'or'): PredicateEvaluator => {
      const children = items.map(compile);
      return (values) => evaluateGroup(logic, children, (child) => child(values));
    };
    function compile(item: Filter): PredicateEvaluator {
      if ('logic' in item) return group(item.filters, item.logic);
      const source = sources.get(item.field)!;
      const resolve = 'value' in item && dynamicRule(item.value, fields, source, item.op);
      const resolveLeft = item.left && dynamicRule(item.left, fields, source, item.op, 'left');
      const operands =
        'value' in item ? (Array.isArray(item.value) ? item.value : [item.value]) : [];
      const literals = operands.map((value) => typedValue(source, value));
      const numeric = ['integer', 'duration', 'currency', 'decimal'].includes(source.type);
      const scalarPredicate = (right: (Scalar | undefined)[], text: unknown, rightNull = false) =>
        compileValuePredicate(
          item.op,
          right.filter((v): v is Exclude<Scalar, null> => v !== null && v !== undefined),
          (a, b) => compare(source, a, b),
          typeof text === 'string' ? text : undefined,
          { rightNull, hasNull: right.includes(null) },
        );
      const literalPredicate = scalarPredicate(literals, 'value' in item && item.value);
      return (values) => {
        try {
          const left = resolveLeft ? resolveLeft(values) : typedValue(source, values[item.field]);
          if (left === undefined || Array.isArray(left)) return undefined;
          if (numeric && (resolveLeft || resolve)) {
            const operand = resolve ? resolve(values) : literals;
            const parts = Array.isArray(operand) ? operand : [operand];
            if (
              resolve &&
              parts.some((value) => value !== null && !(value instanceof FormulaNumber))
            )
              return undefined;
            if (resolveLeft && left !== null && !(left instanceof FormulaNumber)) return undefined;
            const right = parts.map(predicateNumber);
            return compileValuePredicate(
              item.op,
              right.filter((v): v is FormulaNumber => v !== null),
              (a, b) => a.compare(b),
              undefined,
              { rightNull: operand === null, hasNull: right.includes(null) },
            )(predicateNumber(left));
          }
          // Calculated text (including an empty string) is already a value. Only
          // draft inputs pass through field normalization before evaluation.
          const scalar = left instanceof FormulaDate ? typedValue(source, left.raw) : left;
          if (scalar instanceof FormulaNumber) return undefined;
          if (scalar === undefined) return undefined;
          if (!resolve) return literalPredicate(scalar);
          const operand = resolve(values);
          const right = (Array.isArray(operand) ? operand : [operand]).map((v) =>
            v instanceof FormulaNumber
              ? v.toString()
              : typedValue(source, v instanceof FormulaDate ? v.raw : v),
          );
          return right.some((v) => v === undefined)
            ? undefined
            : scalarPredicate(right, operand, operand === null)(scalar);
        } catch {
          return undefined;
        }
      };
    }
    const root = group(nodes, 'and');
    evaluate = (values) => {
      const truth = root(values);
      return truth === undefined ? undefined : truth === true;
    };
  } catch {
    evaluate = () => undefined;
  }
  if (identity) definitions.set(identity, evaluate);
  return evaluate;
}
export function matchesFieldRule(
  raw: unknown,
  values: Readonly<Record<string, unknown>>,
  fields: readonly RuleField[],
): boolean | undefined {
  return compileFieldRule(raw, fields)(values);
}
export function fieldRuleState(
  field: RuleField,
  values: Readonly<Record<string, unknown>>,
  fields: readonly RuleField[],
) {
  function toggled(key: FieldRuleKey, baseline: boolean) {
    const unknown = key === 'required' ? true : false;
    if (field.rulesUnavailable?.includes(key)) return unknown;
    const rule = field.rules?.[key];
    if (!rule) return baseline;
    const match = matchesFieldRule(rule, values, fields);
    return match === undefined ? unknown : baseline !== match;
  }
  return {
    required: toggled('required', field.required === true),
    visible: toggled('visible', field.hidden !== true),
    editable: toggled('editable', field.editability !== 'read_only'),
  };
}
