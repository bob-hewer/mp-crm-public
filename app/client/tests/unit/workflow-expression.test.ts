import { parseFormula } from '@core/formulas/expression-parser';
import { expect, it } from 'vitest';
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
