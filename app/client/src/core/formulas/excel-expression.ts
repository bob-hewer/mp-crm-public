import type * as Formualizer from 'formualizer';
import type { ASTNodeData } from 'formualizer';
import { Temporal } from 'temporal-polyfill';
import functions from '@resources/calculations/excel-functions.json';
import { FormulaDate } from './local-expression';
import { FormulaNumber } from './formula-number';

export type ExcelEngine = Pick<typeof Formualizer, 'Parser' | 'FormulaDialect' | 'Workbook'>;
type Value = string | number | boolean | Date | FormulaDate | FormulaNumber | null;
export type ExcelInput = { kind: string; value: Value; text: string };
type ManagedFormula = { source: string; ids: string[]; kind: string; identity?: string };
type Part = { literal: string } | { tag: string } | { formula: ManagedFormula };
const signatures: Readonly<Record<string, string>> = functions.types;
export const excelFunctions = Object.keys(signatures);
const types: Readonly<Record<string, string>> = {
  number: 'decimal',
  string: 'short_text',
  boolean: 'boolean',
  date: 'date',
  datetime: 'datetime',
  duration: 'duration',
};
const block = /\{\{((?:"(?:[^"]|"")*"|\}(?!\})|[^"\}])*)\}\}/;
const tagOrBlock = new RegExp(block.source + '|\\[@([A-Za-z0-9_-]{1,64})\\]', 'g');
const soleBlock = new RegExp('^' + block.source + '$');
const literalOrTag = /"(?:[^"]|"")*"|\[@([A-Za-z0-9_-]{1,64})\]/g;
export function expressionTokenIds(source: string) {
  return [...source.matchAll(tagOrBlock)].flatMap((match) =>
    match[2] ? [match[2]] : [...match[1]!.matchAll(literalOrTag)].flatMap((item) => item[1] ?? []),
  );
}
export function inputKind(type?: string) {
  if (['integer', 'decimal', 'currency'].includes(type ?? '')) return 'number';
  if (['boolean', 'date', 'datetime', 'duration'].includes(type ?? '')) return type!;
  return 'string';
}

let loading: Promise<ExcelEngine> | undefined;
export function loadExcelExpressionEngine() {
  loading ??= import('formualizer')
    .then(async (engine) => {
      await engine.initializeWasm();
      return engine;
    })
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  return loading;
}

function merge(a: string, b: string) {
  if (a === 'null') return b;
  if (a === b || b === 'null') return a;
  throw new TypeError('Incompatible formula operands');
}

function formulaAstKind(
  node: ASTNodeData,
  kinds: readonly string[],
  budget: { left: number },
): string {
  if (--budget.left < 0) throw new RangeError('Expression operation limit');
  if (node.type === 'number' || node.type === 'boolean') return node.type;
  if (node.type === 'text') return 'string';
  if (node.type === 'reference') {
    const ref = node.reference;
    const type = ref && kinds[ref.rowStart - 1];
    if (type && !ref.sheet && ref.rowStart === ref.rowEnd && ref.colStart === 1 && ref.colEnd === 1)
      return type;
    throw new TypeError('Use inserted tags for field references');
  }
  if (node.type === 'unaryOp') return merge(formulaAstKind(node.operand!, kinds, budget), 'number');
  if (node.type === 'binaryOp') {
    const left = formulaAstKind(node.left!, kinds, budget);
    const right = formulaAstKind(node.right!, kinds, budget);
    if (node.op === '&') return 'string';
    if (['=', '<>', '<', '>', '<=', '>='].includes(node.op ?? '')) {
      merge(left, right);
      return 'boolean';
    }
    if (!['+', '-', '*', '/', '^', '%'].includes(node.op ?? ''))
      throw new TypeError('Invalid arithmetic operator');
    merge(merge(left, right), 'number');
    return 'number';
  }
  if (node.type !== 'function') throw new TypeError('Only scalar formulas are supported');
  const args = (node.args ?? []).map((arg) => formulaAstKind(arg, kinds, budget));
  const result = signatures[node.name ?? ''];
  if (result === 'branch' && args.length === 3 && merge(args[0]!, 'boolean') === 'boolean')
    return merge(args[1]!, args[2]!);
  if (result === 'fallback' && args.length === 2) return merge(args[0]!, args[1]!);
  if (result && result !== 'branch' && result !== 'fallback') return result;
  throw new TypeError('Invalid scalar function');
}

function validateUnbound(node: ASTNodeData, budget: { left: number }) {
  if (--budget.left < 0) throw new RangeError('Expression operation limit');
  if (['reference', 'error', 'array'].includes(node.type))
    throw new TypeError('Use inserted tags for field references');
  for (const child of node.args ?? [node.left, node.right, node.operand])
    if (child) validateUnbound(child, budget);
}

function compileFormula(
  engine: ExcelEngine,
  source: string,
  inputs: ReadonlyMap<string, ExcelInput>,
): ManagedFormula {
  const ids: string[] = [];
  const input = (id: string) => {
    if (!inputs.has(id)) throw new TypeError('Unknown expression tag');
    if (!ids.includes(id)) ids.push(id);
    return 'A' + (ids.indexOf(id) + 1);
  };
  const expression = '=' + source.trim().replace(/^=/, '');
  const parser = (value: string) =>
    new engine.Parser(value, engine.FormulaDialect.OpenFormula).parse();
  // Parse with no available cells first so a manual grid reference cannot alias a tag.
  const unbound = parser(
    expression.replace(literalOrTag, (token, id: string | undefined) => (id ? '0' : token)),
  );
  validateUnbound(unbound, { left: 256 });
  const bound = expression.replace(literalOrTag, (token, id: string | undefined) =>
    id ? input(id) : token,
  );
  const ast = parser(bound);
  const kind = formulaAstKind(
    ast,
    ids.map((id) => inputs.get(id)!.kind),
    { left: 256 },
  );
  return {
    source: bound.replace(/"(?:[^"]|"")*"|;/g, (token) => (token === ';' ? ',' : token)),
    ids,
    kind,
    ...(ast.type === 'reference' && ids.length === 1 ? { identity: ids[0] } : {}),
  };
}

function evaluate(
  engine: ExcelEngine,
  formula: ManagedFormula,
  inputs: ReadonlyMap<string, ExcelInput>,
): Value {
  if (formula.identity) return inputs.get(formula.identity)!.value;
  const book = new engine.Workbook();
  const sheet = 'Expression';
  try {
    book.addSheet(sheet);
    formula.ids.forEach((id, index) => {
      let value = inputs.get(id)!.value;
      if (value instanceof FormulaNumber) {
        value = Number(value.toString());
        if (!Number.isFinite(value)) throw new TypeError('Numeric input exceeds the Excel range');
      } else if (value instanceof FormulaDate) value = new Date(value.raw);
      book.setValue(sheet, index + 1, 1, value);
    });
    book.setFormula(sheet, 1, 2, formula.source);
    const result: unknown = book.evaluateCell(sheet, 1, 2);
    if (typeof result === 'string' && result.startsWith('#')) {
      // evaluateCell projects errors as strings, including spellings that can also be text.
      const { value } = book.inspectCell({ sheet, row: 1, column: 2 }).cell;
      if (value && typeof value === 'object' && 'kind' in value && value.kind === 'error')
        throw new TypeError('Excel evaluation error');
    }
    if (formula.kind === 'date' && typeof result === 'number') return serialDate(result);
    if (
      result === null ||
      typeof result === 'string' ||
      typeof result === 'boolean' ||
      (typeof result === 'number' && Number.isFinite(result)) ||
      result instanceof Date
    )
      return result;
    throw new TypeError('Expected a scalar Excel result');
  } finally {
    book.free();
  }
}

function serialDate(value: number) {
  // Date-returning functions may expose a 1900-system serial, including Excel's
  // fictitious leap day, which has no corresponding CRM date.
  if (!Number.isInteger(value) || value < 0 || value > 2_958_465 || value === 60)
    throw new TypeError('Excel formula returned an invalid date');
  const date = Temporal.PlainDate.from('1899-12-31').add({ days: value - Number(value > 60) });
  return new FormulaDate(date.toString(), 'date');
}

function dateTimeText(value: string) {
  return Temporal.Instant.from(value)
    .toString({ fractionalSecondDigits: 6 })
    .replace(/\.000000Z$/, 'Z');
}

function literalText(value: Value, kind?: string) {
  if (value === null) return '';
  if (value instanceof FormulaNumber) return value.toString();
  if (typeof value === 'number') return FormulaNumber.parse(value).toString();
  if (value instanceof FormulaDate)
    return value.kind === 'date' ? value.raw : dateTimeText(value.raw);
  if (value instanceof Date)
    return kind === 'date' ? value.toISOString().slice(0, 10) : dateTimeText(value.toISOString());
  return String(value);
}

function scalarBlock(source: string) {
  return soleBlock.exec(source.trim().replace(/^=/, '').trim())?.[1];
}

export function stringTemplate(source: string, inputs: ReadonlyMap<string, { kind: string }>) {
  return [...source.matchAll(tagOrBlock)].some(
    (item) => item[2] && inputs.get(item[2])?.kind === 'string',
  );
}

export function compileExcelExpression(
  engine: ExcelEngine,
  source: string,
  inputs: ReadonlyMap<string, ExcelInput>,
) {
  if (!source.trim()) throw new TypeError('An expression is required');
  const scalar = scalarBlock(source);
  if (scalar !== undefined || !stringTemplate(source, inputs)) {
    const formula = compileFormula(engine, scalar ?? source, inputs);
    return {
      type: types[formula.kind] ?? 'short_text',
      evaluate: () => evaluate(engine, formula, inputs),
    };
  }
  const parts: Part[] = [];
  let end = 0;
  for (const match of source.matchAll(tagOrBlock)) {
    const from = match.index;
    if (from > end) parts.push({ literal: source.slice(end, from) });
    if (match[2]) {
      if (!inputs.has(match[2])) throw new TypeError('Unknown expression tag');
      parts.push({ tag: match[2] });
    } else parts.push({ formula: compileFormula(engine, match[1]!, inputs) });
    end = from + match[0].length;
  }
  if (end < source.length) parts.push({ literal: source.slice(end) });
  return {
    type: 'short_text',
    evaluate: () =>
      parts
        .map((part) => {
          if ('literal' in part) return part.literal;
          if ('tag' in part) return inputs.get(part.tag)!.text;
          return literalText(evaluate(engine, part.formula, inputs), part.formula.kind);
        })
        .join(''),
  };
}

export function excelPreviewValue(value: Value, type: string): string | number | boolean | null {
  if (value instanceof Date || value instanceof FormulaDate) return literalText(value, type);
  if (value instanceof FormulaNumber)
    return type === 'decimal' ? value.toFixed(12) : Number(value.toString());
  if (typeof value === 'number' && type === 'decimal')
    return FormulaNumber.parse(value).toFixed(12);
  return value;
}
