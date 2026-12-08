import { parseFormula } from '@core/formulas/expression-parser';
import { FormulaNumber } from '@core/formulas/formula-number';
import { compileLocalExpression } from '@core/formulas/local-expression';
import {
  compileExcelExpression,
  excelPreviewValue,
  expressionTokenIds,
  loadExcelExpressionEngine,
  type ExcelInput,
} from '@core/formulas/excel-expression';
import { describe, expect, it } from 'vitest';
import formulaCases from '../fixtures/formula-cases.json';
import {
  analyzeExpression,
  bindingAnalysis,
  bindingError,
  expressionBinding,
  expressionPreview,
  workflowBinding,
  workflowValueType,
  workflowExpressionFunctions,
} from '@platform/automations/application/workflow-expression';
import type { ReferenceOption } from '@platform/automations/application/reference-options';

const sources: ReferenceOption[] = [
  { value: 'trigger.price', label: 'Стоимость', type: { kind: 'decimal' } },
  { value: 'trigger.quantity', label: 'Количество', type: { kind: 'integer' } },
  {
    value: 'steps.user-one.id',
    label: 'Первый пользователь',
    type: { kind: 'record_id', objects: ['User'] },
  },
  {
    value: 'steps.user-two.id',
    label: 'Второй пользователь',
    type: { kind: 'record_id', objects: ['User'] },
  },
  {
    value: 'steps.company.id',
    label: 'Компания',
    type: { kind: 'record_id', objects: ['Company'] },
  },
];

it('evaluates scalar blocks and templates consistently with the server', async () => {
  const engine = await loadExcelExpressionEngine();
  const inputs = new Map<string, ExcelInput>([
    ['number', { kind: 'number', value: null, text: '' }],
    ['prefix', { kind: 'string', value: 'P', text: 'P' }],
  ]);
  const cases = [
    [' {{ 2+3 }} ', 'decimal', '5.000000000000'],
    ['={{ 2 > 3 }}', 'boolean', false],
    ['{{ DATE(2024;1;2) }}', 'date', '2024-01-02'],
    ['{{ EDATE(DATE(2024;1;2);1) }}', 'date', '2024-02-02'],
    ['[@prefix] {{ WORKDAY(DATE(2024;1;2);1) }}', 'short_text', 'P 2024-01-03'],
    ['{{ "}}" & "#DIV/0!" }}', 'short_text', '}}#DIV/0!'],
    ['[@prefix] {{ "a""}}""b" }} / {{2}}', 'short_text', 'P a"}}"b / 2'],
    ['[@prefix] {{ unfinished " {{ 1 }}', 'short_text', 'P {{ unfinished " 1'],
    ['[@prefix] {{ unfinished [@prefix]', 'short_text', 'P {{ unfinished P'],
    ['{{ [@number] + 5 }}', 'decimal', '5.000000000000'],
    ['{{ [@number] }}', 'decimal', null],
    ['{{ [@number] & "X" }}', 'short_text', 'X'],
    ['x [@prefix] {{ [@number] }} / {{0.1+0.2}}', 'short_text', 'x P  / 0.3'],
    ['"#DIV/0!"', 'short_text', '#DIV/0!'],
  ] as const;
  for (const [source, type, value] of cases) {
    const program = compileExcelExpression(engine, source, inputs);
    expect(program.type, source).toBe(type);
    expect(excelPreviewValue(program.evaluate(), type), source).toBe(value);
  }
  for (const source of ['{{ 2 / [@number] }}', '[@prefix]{{ 2 / [@number] }}', '{{ 2 / 0 }}'])
    expect(() => compileExcelExpression(engine, source, inputs).evaluate(), source).toThrow(
      'Excel evaluation error',
    );
  expect(expressionTokenIds('[@prefix]{{ "[@quoted]" & [@number] }}')).toEqual([
    'prefix',
    'number',
  ]);
  inputs.set('number', {
    kind: 'number',
    value: FormulaNumber.parse('1000000000000.000000000001'),
    text: '1000000000000.000000000001',
  });
  const identity = compileExcelExpression(engine, '{{ [@number] }}', inputs);
  expect(excelPreviewValue(identity.evaluate(), identity.type)).toBe('1000000000000.000000000001');
});

it('displays localized reference names and keeps quoted text literal', () => {
  expect(expressionPreview('Текст {{ ref("steps.user-one.id") + "trigger.price" }}', sources)).toBe(
    'Текст {{ «Первый пользователь» + "trigger.price" }}',
  );
});

it('keeps reference paths and decimals intact around the concatenation operator', () => {
  const refs = [
    { value: 'currentRecord.values.name', label: 'Name', type: { kind: 'short_text' } },
    { value: 'parent.item.column_2', label: 'Suffix', type: { kind: 'long_text' } },
    { value: 'parent.item.amount', label: 'Amount', type: { kind: 'decimal' } },
    {
      value: 'parent.item.contacts',
      label: 'Contacts',
      type: { kind: 'relation', many: true, objects: ['Contact'] },
    },
  ];
  expect(parseFormula("owner.name . ' ' . contact.name")).toEqual(['owner.name', 'contact.name']);
  expect(analyzeExpression('currentRecord.values.name . parent.item.column_2', refs)).toEqual({
    dependencies: ['currentRecord.values.name', 'parent.item.column_2'],
    type: { kind: 'text' },
  });
  expect(
    analyzeExpression('currentRecord.values.name . string(parent.item.amount + 1.25)', refs).type,
  ).toEqual({ kind: 'text' });
  expect(() =>
    analyzeExpression('currentRecord.values.name . parent.item.contacts', refs),
  ).toThrow();
  expect(() => analyzeExpression('1.25 . currentRecord.values.name', refs)).toThrow();
});

it('preserves a single expression type and treats only explicit mixed templates as strings', () => {
  expect(expressionBinding(' {{ trigger.price + 100 }} ')).toEqual({
    $expr: 'trigger.price + 100',
  });
  expect(expressionBinding('Цена: {{ trigger.price + 100 }}')).toEqual({
    $template: 'Цена: {{ trigger.price + 100 }}',
  });
  expect(workflowBinding('Цена: {{ trigger.price }}')).toBeUndefined();
  expect(workflowBinding({ $expr: 'trigger.price', literal: true })).toBeUndefined();
  expect(bindingAnalysis({ $template: 'Скобки: {{ "}}" }}' }, sources).dependencies).toEqual([]);
});

it('accepts numeric computations for target codecs while keeping direct reference identity', () => {
  expect(
    bindingError({ $expr: 'trigger.quantity + 100' }, sources, { kind: 'decimal' }),
  ).toBeUndefined();
  expect(bindingError({ $expr: '100' }, sources, { kind: 'decimal' })).toBeUndefined();
  expect(bindingError({ $expr: 'trigger.quantity' }, sources, { kind: 'decimal' })).toBeDefined();
  expect(bindingError({ $ref: 'trigger.quantity' }, sources, { kind: 'decimal' })).toBeDefined();
});

it('keeps user identity through coalesce and ternaries and only permits typed arrays for to-many relations', () => {
  const target = { kind: 'record_id', objects: ['User'] };
  expect(
    bindingError(
      { $expr: 'coalesce(ref("steps.user-one.id"), ref("steps.user-two.id"))' },
      sources,
      target,
    ),
  ).toBeUndefined();
  expect(
    bindingError(
      { $expr: 'true ? ref("steps.user-one.id") : ref("steps.user-two.id")' },
      sources,
      target,
    ),
  ).toBeUndefined();
  expect(
    bindingError({ $expr: 'true ? ref("steps.user-one.id") : steps.company.id' }, sources, target),
  ).toBeDefined();
  const list = { $expr: '[ref("steps.user-one.id"), ref("steps.user-two.id")]' };
  expect(bindingError(list, sources, target)).toBeDefined();
  expect(
    bindingError(list, sources, { kind: 'relation', objects: ['User'], many: true }),
  ).toBeUndefined();
});

it('keeps string arrays and empty arrays compatible with collections but never with a single record', () => {
  expect(bindingError({ $expr: '["a", "b"]' }, sources, { kind: 'string_array' })).toBeUndefined();
  expect(
    bindingError({ $expr: '[]' }, sources, { kind: 'relation', objects: ['User'], many: true }),
  ).toBeUndefined();
  expect(
    bindingError({ $expr: '[]' }, sources, { kind: 'record_id', objects: ['User'] }),
  ).toBeDefined();
});

it('infers literal foreach collections without inventing record identity for text IDs', () => {
  expect(workflowValueType([1, 2, 3])).toEqual({ kind: 'integer', many: true });
  expect(workflowValueType([true, false])).toEqual({ kind: 'boolean', many: true });
  expect(workflowValueType(['user-id', 'other-user-id'])).toEqual({ kind: 'string_array' });
  expect(workflowValueType([])).toEqual({ kind: 'null', many: true });
  expect(workflowValueType([1, 'mixed'])).toBeUndefined();
  expect(workflowValueType([1.5, 2.5])).toBeUndefined();
  expect(workflowValueType([{ id: 'user-id' }])).toBeUndefined();
  expect(workflowValueType('text')).toBeUndefined();
  expect(workflowValueType({ $expr: '[true, false]' })).toEqual({
    kind: 'boolean',
    many: true,
  });
});

it('does not advertise a clock-dependent expression or infer arithmetic from opaque JSON', () => {
  expect(() => analyzeExpression('elapsedSeconds(trigger.date)', sources)).toThrow();
  const opaque: ReferenceOption[] = [
    { value: 'steps.http.body', label: 'Ответ', type: { kind: 'json' } },
  ];
  expect(
    bindingError({ $expr: 'steps.http.body.price + 100' }, opaque, { kind: 'decimal' }),
  ).toBeDefined();
  expect(
    bindingError({ $expr: 'steps.http.body.price' }, opaque, { kind: 'json' }),
  ).toBeUndefined();
  expect(
    bindingError({ $template: 'Имя: {{ steps.http.body.name }}' }, opaque, {
      kind: 'short_text',
    }),
  ).toBeUndefined();
  expect(
    bindingError({ $expr: 'steps.http.body.name' }, opaque, { kind: 'short_text' }),
  ).toBeDefined();
});

it('requires explicit conversions for schemaless values without creating relation identity', () => {
  const opaque: ReferenceOption[] = [
    { value: 'steps.http-one.body', label: 'Ответ', type: { kind: 'json' } },
  ];
  expect(workflowExpressionFunctions).toEqual(
    expect.arrayContaining(['number', 'string', 'array']),
  );
  const price = { $expr: 'number(ref("steps.http-one.body.price")) + 100' };
  expect(bindingAnalysis(price, opaque)).toEqual({
    dependencies: ['steps.http-one.body.price'],
    type: { kind: 'number' },
  });
  expect(bindingError(price, opaque, { kind: 'decimal' })).toBeUndefined();
  expect(
    bindingError({ $expr: 'string(ref("steps.http-one.body.name"))' }, opaque, {
      kind: 'short_text',
    }),
  ).toBeUndefined();
  expect(
    bindingError({ $expr: 'string(ref("steps.http-one.body.owner"))' }, opaque, {
      kind: 'record_id',
      objects: ['User'],
    }),
  ).toBeDefined();
  expect(workflowValueType({ $expr: 'array(ref("steps.http-one.body.items"))' }, opaque)).toEqual({
    kind: 'json',
    many: true,
  });
});

it.each([
  'window.alert(1)',
  'trigger.price = 5',
  'let amount = 1; amount',
  'ref(trigger.price)',
  'ref("steps.user-one.id", "other")',
  'ref("input.__proto__.x")',
  'trigger.price +',
  'number()',
  'array(input.x, input.y)',
  'boolean(input.flag)',
  `1${'+1'.repeat(260)}`,
])('rejects unsupported or unbounded expression %s', (value) => {
  expect(() => analyzeExpression(value, sources)).toThrow();
});

it('extracts real references only and excludes plain strings and quoted path-like values', () => {
  expect(
    analyzeExpression('concat("steps.not-run.id", ref("steps.user-one.id"))', sources).dependencies,
  ).toEqual(['steps.user-one.id']);
  expect(bindingError({ $expr: 'ref("steps.not-run.id")' }, sources)).toBeDefined();
  expect(() =>
    analyzeExpression(Array.from({ length: 17 }, (_, index) => `input.value${index}`).join('+')),
  ).toThrow();
  expect(() => bindingAnalysis({ $template: '{{ 1 }}'.repeat(33) })).toThrow();
  expect(() => bindingAnalysis({ $template: 'text {{ "unfinished }}' })).toThrow();
});

describe('shared formula conformance', () => {
  it.each(formulaCases.expressions)('$name', ({ source, expected }) => {
    const actual = compileLocalExpression(source).evaluate((reference) => {
      throw new Error(`Unexpected local reference: ${reference}`);
    });
    if (expected === null) {
      expect(actual).toBeNull();
      return;
    }
    expect(actual).toBeInstanceOf(FormulaNumber);
    const number = actual as FormulaNumber;
    expect([String(number.numerator), String(number.denominator)]).toEqual(expected);
  });

  it.each(formulaCases.programs)('$name', ({ source, references }) => {
    expect([...parseFormula(source)].sort()).toEqual(references);
  });

  it.each(formulaCases.limits)(
    '$name',
    ({ left, body, right, accept, reject, rejectSuffix, clientError }) => {
      expect(parseFormula(left.repeat(accept) + body + right.repeat(accept))).toEqual([]);
      expect(() =>
        parseFormula(left.repeat(reject) + body + right.repeat(reject) + (rejectSuffix ?? '')),
      ).toThrow(expect.objectContaining({ labelKey: clientError }));
    },
  );

  it('bounds normalized numeric bit widths', () => {
    const { accepted, rejected } = formulaCases.numericBits;
    const allowed = 1n << BigInt(accepted - 1);
    const oversized = 1n << BigInt(rejected - 1);
    expect(new FormulaNumber(allowed, 1n).numerator).toBe(allowed);
    expect(new FormulaNumber(1n, allowed).denominator).toBe(allowed);
    expect(() => new FormulaNumber(oversized, 1n)).toThrow(RangeError);
    expect(() => new FormulaNumber(1n, oversized)).toThrow(RangeError);
  });
});
