import { LocalizedError } from '@core/i18n/localized-error';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { formulaFunctions, formulaToken, parseFormula } from '@core/formulas/expression-parser';
import excelCatalogue from '@resources/calculations/excel-functions.json';
import { compatible, type ReferenceOption, type ValueType } from './binding-types';
import {
  expressionProgramText,
  expressionSource,
  expressionSourceText,
  type ExpressionSource,
} from './expression-source';

export type WorkflowBinding =
  { $ref: string } | { $expr: ExpressionSource } | { $template: ExpressionSource };
const conversions: Readonly<Record<string, ValueType>> = {
  number: { kind: 'number' },
  string: { kind: 'text' },
  array: { kind: 'json', many: true },
};
const excelArities = Object.fromEntries(
  Object.entries(excelCatalogue.bindingArities).map(([name, count]) => [
    name,
    [count[0]!, count[1]!] as const,
  ]),
);
const bindingFunctions = { ...formulaFunctions, ...excelArities };
const excelTypes: Readonly<Record<string, string>> = excelCatalogue.types;
export const workflowExpressionFunctions = [
  ...Object.keys(formulaFunctions).filter((name) => name !== 'elapsedSeconds'),
  ...Object.keys(conversions),
  ...Object.keys(excelArities),
];
type Analysis = { dependencies: string[]; type?: ValueType };
type TemplatePart = { text: string } | { expression: string; source: string };
const roots = new Set(['input', 'trigger', 'steps', 'item', 'index', 'parent', 'currentRecord']);
const tokenPattern =
  /\s+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*|\?\?|&&|\|\||==|!=|<=|>=|[+*/%<>!?:(),[\]{};=.-]/gy;

export function workflowBinding(value: unknown): WorkflowBinding | undefined {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1
  )
    return undefined;
  if ('$ref' in value && typeof value.$ref === 'string') return value as WorkflowBinding;
  if ('$expr' in value && expressionSource.safeParse(value.$expr).success)
    return value as WorkflowBinding;
  if ('$template' in value && expressionSource.safeParse(value.$template).success)
    return value as WorkflowBinding;
  return undefined;
}

export function workflowBindingVersion(value: WorkflowBinding | undefined): 1 | 2 {
  if (!value || '$ref' in value) return 1;
  const source = '$expr' in value ? value.$expr : value.$template;
  return typeof source === 'string' ? 1 : source.version;
}

export function referenceExpression(path: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(path)
    ? path
    : `ref(${JSON.stringify(path)})`;
}

/** Visit references without interpreting ordinary quoted text as a field path. */
export function mapExpressionReferences(
  source: string,
  replace: (path: string) => string | undefined,
): string {
  return source.replace(
    /\bref\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+/g,
    (token: string, quoted?: string) =>
      quoted
        ? (replace(decodeFormulaString(quoted)) ?? token)
        : /^[A-Za-z_]/.test(token)
          ? (replace(token) ?? token)
          : token,
  );
}

/** Show step names in the resting expression without changing its persisted references. */
export function expressionPreview(source: string, options: readonly ReferenceOption[]): string {
  const labels = new Map(options.map((item) => [item.value, item.label]));
  try {
    return templateParts(source)
      .map((part) => {
        if ('text' in part) return part.text;
        analyzeExpression(part.expression);
        const readable = mapExpressionReferences(part.expression, (path) => {
          const label = labels.get(path);
          return label ? `«${label}»` : undefined;
        });
        return `{{ ${readable} }}`;
      })
      .join('');
  } catch {
    return source;
  }
}

export function bindingText(value: WorkflowBinding): string {
  if ('$template' in value) return expressionSourceText(value.$template);
  const expression =
    '$expr' in value ? expressionProgramText(value.$expr) : referenceExpression(value.$ref);
  return `{{ ${expression} }}`;
}

export function templateParts(source: string): TemplatePart[] {
  if (source.length > 16000) throw new LocalizedError('automationsTheTemplateMustNotExceed16000');
  const parts: TemplatePart[] = [];
  let position = 0;
  let count = 0;
  while (position < source.length) {
    const start = source.indexOf('{{', position);
    if (start < 0) {
      parts.push({ text: source.slice(position) });
      break;
    }
    if (start > position) parts.push({ text: source.slice(position, start) });
    let quote = '';
    let end = start + 2;
    for (; end < source.length; end++) {
      const char = source[end]!;
      if (quote) {
        if (char === '\\') end++;
        else if (char === quote) quote = '';
      } else if (char === '"' || char === "'") quote = char;
      else if (source.slice(end, end + 2) === '}}') break;
    }
    if (end >= source.length) throw new LocalizedError('automationsCloseTheExpressionWith');
    if (++count > 32) throw new LocalizedError('automationsATemplateCanContainUpTo32');
    parts.push({
      expression: source.slice(start + 2, end).trim(),
      source: source.slice(start, end + 2),
    });
    position = end + 2;
  }
  return parts;
}

/** Called only in explicit fx mode: ordinary strings never acquire expression semantics. */
export function expressionBinding(source: string, version: 1 | 2 = 1): WorkflowBinding {
  try {
    const parts = templateParts(source.trim());
    if (parts.length === 1 && 'expression' in parts[0]!) {
      const expression = parts[0].expression;
      return { $expr: version === 1 ? expression : { source: expression, version } };
    }
  } catch {
    /* Keep an incomplete template editable; validation reports the error. */
  }
  return { $template: version === 1 ? source : { source, version } };
}

function tokens(source: string): string[] {
  const result: string[] = [];
  let position = 0;
  while (position < source.length) {
    tokenPattern.lastIndex = position;
    const match = tokenPattern.exec(source);
    if (!match)
      throw new LocalizedError('automationsInvalidExpressionCharacterValue1', {
        value1: String(position + 1),
      });
    position = tokenPattern.lastIndex;
    if (match[0].trim()) result.push(formulaToken(source, match.index, match[0]));
    if (result.length > 512) throw new LocalizedError('automationsTheExpressionIsTooComplex');
  }
  return result;
}

export function decodeFormulaString(token: string): string {
  return token.slice(1, -1).replace(/\\(u[\da-fA-F]{4}|.)/g, (_match, escape: string) => {
    if (escape.startsWith('u')) return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    return (
      ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' } as Record<string, string>)[escape] ?? escape
    );
  });
}

function referencePath(path: string): string {
  const parts = path.split('.');
  if (
    !roots.has(parts[0]!) ||
    parts.some((part) => !part || ['__proto__', 'prototype', 'constructor'].includes(part))
  )
    throw new LocalizedError('automationsInvalidAutomationDataPath');
  return path;
}

/** Adapt paths to the existing bounded formula grammar; never evaluate author input in the browser. */
export function analyzeExpression(
  source: string,
  sources: readonly ReferenceOption[] = [],
  version: 1 | 2 = 1,
): Analysis {
  if (!source.trim() || source.length > 4096)
    throw new LocalizedError('automationsAnExpressionMustContain1To4');
  const original = tokens(source);
  const adapted: string[] = [];
  const refs = new Map<string, string>();
  const add = (path: string) => {
    let suffix = refs.size;
    while (original.includes(`workflowValue${suffix}`) || refs.has(`workflowValue${suffix}`))
      suffix++;
    const name = `workflowValue${suffix}`;
    refs.set(name, referencePath(path));
    adapted.push(name);
  };
  for (let index = 0; index < original.length; index++) {
    const token = original[index]!;
    if (token === 'elapsedSeconds' && original[index + 1] === '(')
      throw new LocalizedError('automationsUseSavedDatesInAutomationsElapsedSecondsDepends');
    if (['let', 'const', 'return', 'if', 'else', ';', '{', '}', '='].includes(token))
      throw new LocalizedError('automationsEnterOneExpressionWithoutCommandsOrAssignments');
    if (token === 'ref' && original[index + 1] === '(') {
      const argument = original[index + 2];
      if (!argument || !['"', "'"].includes(argument[0]!) || original[index + 3] !== ')')
        throw new LocalizedError('automationsRefTakesASingleQuotedPath');
      // String escape validation remains owned by the canonical parser.
      parseFormula(argument);
      add(decodeFormulaString(argument));
      index += 3;
    } else if (roots.has(token)) {
      let path = token;
      while (
        original[index + 1] === '.path' &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(original[index + 2] ?? '')
      ) {
        path += `.${original[index + 2]}`;
        index += 2;
      }
      add(path);
    } else adapted.push(token);
  }
  // Conversion calls share the canonical one-argument grammar. Keep their real names
  // for type feedback; the browser never executes either form.
  const syntax = adapted.map((token, index) =>
    Object.hasOwn(conversions, token) && adapted[index + 1] === '(' ? 'abs' : token,
  );
  const parsed = parseFormula(syntax.join(' '), { functions: bindingFunctions, emit() {} });
  if (parsed.some((name) => !refs.has(name)))
    throw new LocalizedError('automationsUseTriggerFieldsInputItemIndexOr');
  const dependencies = [...new Set(parsed.map((name) => refs.get(name)!))];
  if (dependencies.length > 16)
    throw new LocalizedError('automationsAnExpressionCanReferenceUpTo16');
  return { dependencies, type: expressionType(adapted, refs, sources, version) };
}

const numeric = (type?: ValueType) =>
  !!type && !type.many && ['number', 'integer', 'decimal', 'currency'].includes(type.kind);
const text = (type?: ValueType) =>
  !!type &&
  !type.many &&
  [
    'text',
    'short_text',
    'long_text',
    'url',
    'email',
    'phone',
    'enum',
    'uuid',
    'auto_number',
  ].includes(type.kind);
function joinType(left?: ValueType, right?: ValueType): ValueType | undefined {
  if (left?.kind === 'null' && (!left.many || right?.many)) return right;
  if (right?.kind === 'null' && (!right.many || left?.many)) return left;
  if (!left || !right) return undefined;
  if (compatible(left, right) && compatible(right, left)) return left;
  if (numeric(left) && numeric(right)) return { kind: 'number' };
  if (text(left) && text(right)) return { kind: 'text' };
  throw new LocalizedError('automationsExpressionBranchesMustReturnCompatibleTypes');
}

function sourceType(path: string, sources: readonly ReferenceOption[]): ValueType | undefined {
  return (
    sources.find((source) => source.value === path)?.type ??
    (sources.some((source) => source.type?.kind === 'json' && path.startsWith(`${source.value}.`))
      ? { kind: 'json' }
      : undefined)
  );
}

/** Type feedback after syntax has been accepted by parseFormula; the server checker is authoritative. */
function expressionType(
  parts: string[],
  refs: Map<string, string>,
  sources: readonly ReferenceOption[],
  version: 1 | 2,
): ValueType | undefined {
  const priority: Record<string, number> = {
    '??': 1,
    '||': 2,
    '&&': 3,
    '==': 4,
    '!=': 4,
    '<': 5,
    '<=': 5,
    '>': 5,
    '>=': 5,
    '.': 6,
    '+': 6,
    '-': 6,
    '*': 7,
    '/': 7,
    '%': 7,
  };
  const empty = (type?: ValueType) => version === 2 && type?.kind === 'null' && !type.many;
  let cursor = 0;
  const parse = (minimum = 0): ValueType | undefined => {
    const token = parts[cursor++]!;
    let result: ValueType | undefined;
    if (token === '(') {
      result = parse();
      cursor++;
    } else if (['!', '+', '-'].includes(token)) {
      const operand = parse(8);
      if (token === '!') result = { kind: 'boolean' };
      else if (numeric(operand) || empty(operand)) result = { kind: 'number' };
    } else if (token === '[') {
      const items: (ValueType | undefined)[] = [];
      if (parts[cursor] !== ']')
        do {
          items.push(parse());
        } while (parts[cursor] === ',' && ++cursor);
      cursor++;
      if (items.some((item) => item?.many))
        throw new LocalizedError('automationsNestedArraysAreNotSupportedInExpressions');
      const item = items.length ? items.reduce(joinType) : { kind: 'null' };
      result = item ? (text(item) ? { kind: 'string_array' } : { ...item, many: true }) : undefined;
    } else if (token === 'true' || token === 'false') result = { kind: 'boolean' };
    else if (token === 'null') result = { kind: 'null' };
    else if (/^\d/.test(token)) result = { kind: 'number' };
    else if (['"', "'"].includes(token[0]!)) result = { kind: 'text' };
    else if (refs.has(token)) result = sourceType(refs.get(token)!, sources);
    else if (
      parts[cursor] === '(' &&
      (Object.hasOwn(bindingFunctions, token) || Object.hasOwn(conversions, token))
    ) {
      cursor++;
      const args: (ValueType | undefined)[] = [];
      if (parts[cursor] !== ')')
        do {
          args.push(parse());
        } while (parts[cursor] === ',' && ++cursor);
      cursor++;
      if (Object.hasOwn(conversions, token)) result = conversions[token];
      else if (token === 'IF') {
        if (args[0] && (args[0].kind !== 'boolean' || args[0].many))
          throw new LocalizedError('automationsTheResultTypeIsNotCompatibleWith');
        result = joinType(args[1], args[2]);
      } else if (Object.hasOwn(excelArities, token)) {
        if (
          ['ABS', 'SUM', 'PMT', 'ROUND'].includes(token) &&
          args.some((arg) => arg && arg.kind !== 'null' && !numeric(arg))
        )
          throw new LocalizedError('automationsTheResultTypeIsNotCompatibleWith');
        if (token === 'LEN' && args[0] && args[0].kind !== 'null' && !text(args[0]))
          throw new LocalizedError('automationsTheResultTypeIsNotCompatibleWith');
        result = { kind: excelTypes[token] === 'string' ? 'text' : 'number' };
      } else if (['contains', 'startsWith', 'endsWith'].includes(token))
        result = { kind: 'boolean' };
      else if (token === 'length')
        result = { kind: args[0]?.many || args[0]?.kind === 'records' ? 'integer' : 'number' };
      else if (['concat', 'lower', 'upper', 'trim', 'left', 'right'].includes(token))
        result = { kind: 'text' };
      else if (token === 'dateValue') result = { kind: 'date' };
      else if (token === 'datetimeValue') result = { kind: 'datetime' };
      else if (token === 'durationValue') result = { kind: 'duration' };
      else if (token === 'coalesce') result = args.length ? args.reduce(joinType) : undefined;
      else result = { kind: 'number' };
    }
    while (cursor < parts.length) {
      const operator = parts[cursor]!;
      const level = priority[operator];
      if (level === undefined || level < minimum) break;
      cursor++;
      const right = parse(level + 1);
      if (operator === '.') {
        if (
          (result && result.kind !== 'null' && !text(result)) ||
          (right && right.kind !== 'null' && !text(right))
        )
          throw new LocalizedError('automationsTheResultTypeIsNotCompatibleWith');
        result = { kind: 'text' };
      } else if (operator === '??') result = joinType(result, right);
      else if (['||', '&&', '==', '!=', '<', '<=', '>', '>='].includes(operator))
        result = { kind: 'boolean' };
      else if ((numeric(result) || empty(result)) && (numeric(right) || empty(right)))
        result = { kind: 'number' };
      else if (operator === '+' && (text(result) || empty(result)) && (text(right) || empty(right)))
        result = { kind: 'text' };
      else if (result && right)
        throw new LocalizedError('automationsArithmeticRequiresNumericValues');
      else result = undefined;
    }
    if (minimum === 0 && parts[cursor] === '?') {
      cursor++;
      const yes = parse();
      cursor++;
      result = joinType(yes, parse());
    }
    return result;
  };
  return parse();
}

export function bindingAnalysis(
  value: WorkflowBinding,
  sources: readonly ReferenceOption[] = [],
): Analysis {
  if ('$ref' in value)
    return {
      dependencies: [referencePath(value.$ref)],
      type: sourceType(value.$ref, sources),
    };
  const version = workflowBindingVersion(value);
  if ('$expr' in value)
    return analyzeExpression(expressionProgramText(value.$expr), sources, version);
  const analyses = templateParts(expressionSourceText(value.$template)).flatMap((part) =>
    'expression' in part ? [analyzeExpression(part.expression, sources, version)] : [],
  );
  if (
    analyses.some(
      (item) =>
        item.type &&
        (item.type.many ||
          item.type.polymorphic ||
          [
            'record',
            'records',
            'string_array',
            'multi_enum',
            'multi_url',
            'multi_email',
            'multi_phone',
            'array',
          ].includes(item.type.kind)),
    )
  )
    throw new LocalizedError('automationsOnlyScalarValuesCanBeInsertedInto');
  return {
    dependencies: [...new Set(analyses.flatMap((item) => item.dependencies))],
    type: { kind: 'text' },
  };
}

export function bindingError(
  value: unknown,
  sources: readonly ReferenceOption[],
  expected?: ValueType,
): string | undefined {
  const binding = workflowBinding(value);
  if (!binding) return undefined;
  try {
    const analysis = bindingAnalysis(binding, sources);
    for (const path of analysis.dependencies) {
      // Configured actions guarantee a collection, but only record scope guarantees a record.
      // The opaque input root must not make unavailable reserved fields valid through a cast.
      if (
        sources.some(
          (source) => source.value === 'input.records' && source.type?.kind === 'records',
        ) &&
        !sources.some((source) => source.value === 'input.record.id') &&
        ['input.record', 'input.recordId'].some(
          (root) => path === root || path.startsWith(`${root}.`),
        )
      )
        throw new LocalizedError('automationsTheActionDoesNotProvideAnIndividual');
      if (sources.some((source) => source.value === path)) continue;
      // Untyped inputs/HTTP payloads have no statically known schema. Typed record fields do.
      if (
        sources.some(
          (source) =>
            (!source.type || source.type.kind === 'json') && path.startsWith(`${source.value}.`),
        )
      )
        continue;
      throw new LocalizedError('automationsSourceUnavailableSelectATriggerFieldOr');
    }
    const computedNumber =
      analysis.type?.kind === 'number' &&
      !analysis.type.many &&
      expected &&
      !expected.many &&
      ['integer', 'decimal', 'currency'].includes(expected.kind);
    if (
      analysis.type?.kind === 'null' &&
      analysis.type.many &&
      expected &&
      !expected.many &&
      !['string_array', 'multi_email', 'multi_phone', 'array', 'json'].includes(expected.kind)
    )
      throw new LocalizedError('automationsAnArrayCannotBeUsedInPlace');
    if (
      expected &&
      analysis.type &&
      analysis.type.kind !== 'null' &&
      !computedNumber &&
      !compatible(analysis.type, expected)
    )
      throw new LocalizedError('automationsTheResultTypeIsNotCompatibleWith');
    if (expected && ['record_id', 'relation'].includes(expected.kind) && !analysis.type)
      throw new LocalizedError('automationsSelectAResultFromACompatibleObject');
  } catch (error) {
    return publicErrorDescription(error);
  }
  return undefined;
}

export function workflowValueType(
  value: unknown,
  sources: readonly ReferenceOption[] = [],
): ValueType | undefined {
  const binding = workflowBinding(value);
  if (binding) return bindingAnalysis(binding, sources).type;
  if (!Array.isArray(value)) return undefined;
  if (value.length === 0) return { kind: 'null', many: true };
  if (value.every((item) => typeof item === 'string')) return { kind: 'string_array' };
  if (value.every((item) => typeof item === 'boolean')) return { kind: 'boolean', many: true };
  if (value.every((item) => typeof item === 'number' && Number.isSafeInteger(item)))
    return { kind: 'integer', many: true };
  return undefined;
}
