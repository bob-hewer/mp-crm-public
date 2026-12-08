import { describe, expect, it } from 'vitest';
import cases from '../fixtures/field-rule-cases.json';
import { conditionOperators } from '@core/filters/condition-types';
import {
  fieldRuleState,
  invalidRuleValue,
  matchesFieldRule,
  validateFieldRule,
  compileFieldRule,
} from '@core/filters/field-rules';

const fields = Object.entries(cases.fields).map(([key, definition]) => ({ key, ...definition }));
describe('field rule client/server conformance', () => {
  it('preserves an unavailable draft operand until a group has a decisive child', () => {
    for (const logic of ['and', 'or'] as const) {
      const filters = [
        {
          logic,
          filters: [
            { field: 'price', op: 'gt', value: '0' },
            { field: 'flag', op: 'eq', value: true },
          ],
        },
      ];
      const decisive = logic === 'or';
      expect(matchesFieldRule(filters, { price: invalidRuleValue, flag: decisive }, fields)).toBe(
        decisive,
      );
      expect(
        matchesFieldRule(filters, { price: invalidRuleValue, flag: !decisive }, fields),
      ).toBeUndefined();
    }
  });
  it('evaluates a calculated left operand against the original draft on the right', () => {
    const condition = {
      field: 'count',
      op: 'gt',
      left: { $expr: { source: 'currentRecord.values.count + 1', version: 2 } },
      value: { $field: 'count' },
    };
    expect(matchesFieldRule([condition], { count: 2 }, fields)).toBe(true);
    expect(matchesFieldRule([condition], { count: invalidRuleValue }, fields)).toBeUndefined();
    expect(
      matchesFieldRule(
        [{ field: 'amount', op: 'gt', left: { $expr: '1 / 3' }, value: '0.3333333333332' }],
        {},
        fields,
      ),
    ).toBe(true);
    expect(() =>
      validateFieldRule(
        [{ ...condition, left: { $expr: 'currentRecord.values.missing' } }],
        fields,
      ),
    ).toThrow();
  });
  it('keeps an empty text expression distinct from a missing field', () => {
    const fields = [{ key: 'name', type: 'short_text' }];
    expect(
      matchesFieldRule(
        [{ field: 'name', op: 'is_null', left: { $expr: 'concat("", "")' } }],
        {},
        fields,
      ),
    ).toBe(false);
  });
  it('compares calculated fractions without losing precision', () => {
    expect(
      matchesFieldRule(
        [{ field: 'amount', op: 'lt', value: { $expr: '1 / 3' } }],
        { amount: '0.3333333333332' },
        fields,
      ),
    ).toBe(true);
  });
  it('keeps values beyond 256 digits exact within the numeric storage range', () => {
    const integral = '9'.repeat(300);
    expect(
      matchesFieldRule(
        [{ field: 'price', op: 'gt', value: integral + '.00' }],
        { price: integral + '.01' },
        fields,
      ),
    ).toBe(true);
  });
  it.each([
    ['short_text', 'alphabet', 'beta'],
    ['long_text', 'alphabet', 'beta'],
    ['url', 'https://a.example/', 'https://b.example/'],
    ['enum', 'alpha', 'beta'],
    ['integer', 0, 1],
    ['decimal', '-0.00', '0.01'],
    ['currency', '0.00', '0.01'],
    ['duration', 0, 1],
    ['boolean', false, true],
    ['date', '2026-11-26', '2026-11-27'],
    ['datetime', '2026-11-27T00:00:00Z', '2026-11-27T00:00:00.000001Z'],
  ] as const)(
    'evaluates all %s operators in all three conditional properties',
    (type, low, high) => {
      const source = { key: 'source', type };
      for (const op of conditionOperators(type)) {
        const membership = op === 'in' || op === 'not_in';
        const operand = membership ? [high] : high;
        const condition = validateFieldRule(
          [
            {
              field: source.key,
              op,
              ...(['is_null', 'is_not_null'].includes(op) ? {} : { value: operand }),
            },
          ],
          [source],
        );
        const target = {
          key: 'target',
          type: 'short_text',
          rules: { required: condition, editable: condition, visible: condition },
        };
        for (const value of [low, high, null]) {
          const equal = value === high;
          const matched =
            value === null
              ? op === 'is_null'
              : op === 'is_not_null' ||
                op === 'lte' ||
                (equal
                  ? ['eq', 'gte', 'in', 'contains', 'starts_with', 'ends_with']
                  : ['ne', 'lt', 'not_in', 'not_contains', 'not_starts_with', 'not_ends_with']
                ).includes(op);
          expect(fieldRuleState(target, { source: value }, [source]), op).toEqual({
            required: matched,
            editable: !matched,
            visible: !matched,
          });
        }
        expect(fieldRuleState(target, { source: high }, []), op).toEqual({
          required: true,
          editable: false,
          visible: false,
        });
      }
    },
  );
  it('compiles one immutable definition and replaces it on model/policy changes', () => {
    const rule = [{ field: 'count', op: 'gt', value: 0 }];
    const evaluator = compileFieldRule(rule, fields);
    expect(compileFieldRule(rule, fields)).toBe(evaluator);
    expect(evaluator({ count: 1 })).toBe(true);
    expect(evaluator({ count: -1 })).toBe(false);
    const restricted = fields.filter((field) => field.key !== 'count');
    expect(compileFieldRule(rule, restricted)({ count: 1 })).toBeUndefined();
    expect(compileFieldRule([{ field: 'count', op: 'gt', value: 5 }], fields)({ count: 1 })).toBe(
      false,
    );
  });
  for (const entry of cases.cases)
    it(entry.name, () => {
      if ('valid' in entry && entry.valid === false) {
        expect(() => validateFieldRule(entry.filters, fields)).toThrow();
        expect(matchesFieldRule(entry.filters, entry.values, fields)).toBeUndefined();
      } else
        expect(matchesFieldRule(entry.filters, entry.values, fields)).toBe(
          'match' in entry ? entry.match : undefined,
        );
    });
  it('fails closed on unavailable rules and invalid local input without treating false or zero as empty', () => {
    const field = {
      key: 'probe',
      type: 'short_text',
      rules: { visible: validateFieldRule([{ field: 'count', op: 'gt', value: 0 }], fields) },
    };
    expect(fieldRuleState(field, { count: invalidRuleValue }, fields).visible).toBe(false);
    expect(fieldRuleState({ ...field, rulesUnavailable: ['editable'] }, {}, fields).editable).toBe(
      false,
    );
    expect(fieldRuleState({ ...field, required: true }, {}, fields).required).toBe(true);
  });
  it('evaluates versioned arithmetic and concatenation with the previous rule beside it', () => {
    const values = { count: 2, spare: null, text: 'prefix' };
    const numeric = {
      field: 'count',
      op: 'eq',
      value: { $expr: 'currentRecord.values.spare + 2' },
    };
    const text = { field: 'text', op: 'eq', value: { $expr: 'concat("prefix", null)' } };
    const definition = [
      ...fields,
      { key: 'text', type: 'short_text' },
      { key: 'spare', type: 'integer' },
    ];
    for (const condition of [numeric, text]) {
      expect(matchesFieldRule([condition], values, definition)).toBe(false);
      expect(
        matchesFieldRule(
          [{ ...condition, value: { $expr: { source: condition.value.$expr, version: 2 } } }],
          values,
          definition,
        ),
      ).toBe(true);
    }
  });
  it('rejects division in the versioned SQL-compatible rule subset', () => {
    expect(() =>
      validateFieldRule(
        [{ field: 'count', op: 'eq', value: { $expr: { source: '4 / 2', version: 2 } } }],
        fields,
      ),
    ).toThrow('filtersVersionedOperationUnavailable');
  });
  it('preserves microsecond datetime precision', () => {
    expect(
      matchesFieldRule(
        [{ field: 'time', op: 'gt', value: '2026-10-01T10:00:00.000001Z' }],
        { time: '2026-10-01T13:00:00.000002+03:00' },
        fields,
      ),
    ).toBe(true);
  });
  it.each([false, true])(
    'toggles each baseline only on a matching rule (baseline %s)',
    (baseline) => {
      const condition = validateFieldRule([{ field: 'flag', op: 'eq', value: true }], fields);
      const field = {
        key: 'probe',
        type: 'short_text',
        required: baseline,
        hidden: !baseline,
        editability: baseline ? 'editable' : 'read_only',
        rules: { required: condition, visible: condition, editable: condition },
      };
      expect(fieldRuleState(field, { flag: false }, fields)).toEqual({
        required: baseline,
        visible: baseline,
        editable: baseline,
      });
      expect(fieldRuleState(field, { flag: true }, fields)).toEqual({
        required: !baseline,
        visible: !baseline,
        editable: !baseline,
      });
    },
  );
  it('rejects excessive nesting, condition count and computed sources', () => {
    const leaf = { field: 'count', op: 'eq', value: 0 };
    let group: unknown = leaf;
    for (let depth = 0; depth < 5; depth++) group = { logic: 'and', filters: [group] };
    expect(() => validateFieldRule([group], fields)).toThrow();
    expect(() =>
      validateFieldRule(
        Array.from({ length: 21 }, () => leaf),
        fields,
      ),
    ).toThrow();
    expect(() =>
      validateFieldRule(
        [leaf],
        fields.map((field) => ({ ...field, computed: true })),
      ),
    ).toThrow();
  });
});
