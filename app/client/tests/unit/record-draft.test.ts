import { describe, expect, it } from 'vitest';
import {
  compileDraft,
  inputEntry,
  type DraftEntry,
  type DraftInput,
} from '@core/forms/record-draft';
import { sameValue } from '@core/records/value-equality';
import { DecimalHandler } from '@core/fields/handlers/decimal-handler';
import { IntegerHandler } from '@core/fields/handlers/integer-handler';
import { field, object, runtime } from './fixtures';

function draft(entries: Record<string, DraftEntry>): Record<string, DraftEntry> {
  return entries;
}
function value(input: DraftInput): DraftEntry {
  return { input, state: 'value' };
}
function nullable(input: DraftInput = ''): DraftEntry {
  return { input, state: 'null' };
}
describe('record commands preserve intent and exact values', () => {
  const model = object([
    field('name'),
    field('count', 'integer'),
    field('active', 'boolean'),
    field('amount', 'decimal'),
  ]);
  it('never inserts omitted properties', () => {
    expect(compileDraft(model, {}, undefined, runtime, 'UTC', 'ru').values).toEqual({});
  });
  it('retains zero, false, null, empty strings and exact decimals', () => {
    const result = compileDraft(
      model,
      draft({
        name: nullable(''),
        count: value('0'),
        active: value(false),
        amount: value('123456789012345678.10'),
      }),
      undefined,
      runtime,
      'UTC',
      'ru',
    );
    expect(result.issues).toEqual([]);
    expect(result.values).toEqual({
      name: null,
      count: 0,
      active: false,
      amount: '123456789012345678.10',
    });
  });
  it('does not send untouched values or no-op updates', () => {
    const result = compileDraft(
      model,
      draft({ name: value('Name') }),
      { name: 'Name', count: 3 },
      runtime,
      'UTC',
      'en',
    );
    expect(result.values).toEqual({});
  });
  it('clears null explicitly instead of treating it as absent', () => {
    expect(inputEntry(field(), null, runtime, 'UTC', 'en').state).toBe('null');
    expect(
      compileDraft(model, draft({ name: value('') }), { name: null }, runtime, 'UTC', 'en').values,
    ).toEqual({});
  });
  it('keeps an explicitly empty Markdown description distinct from legacy fallback', () => {
    const task = object([
      field('descriptionMarkdown', 'long_text', { config: { preserveEmpty: true } }),
    ]);
    const result = compileDraft(
      task,
      { descriptionMarkdown: value('') },
      { descriptionMarkdown: null },
      runtime,
      'UTC',
      'en',
    );
    expect(result.issues).toEqual([]);
    expect(result.values).toEqual({ descriptionMarkdown: '' });
  });
  it.each(['read_only', 'api_only'] as const)(
    'cannot submit %s even with forged draft input',
    (editability) => {
      const restricted = object([field('name', 'short_text', { editability })]);
      expect(
        compileDraft(restricted, draft({ name: value('x') }), {}, runtime, 'UTC', 'ru').issues[0]
          ?.code,
      ).toBe('notEditable');
    },
  );
  it('cannot submit computed or hidden fields', () => {
    const restricted = object([field('name', 'short_text', { computed: true })]);
    expect(
      compileDraft(
        restricted,
        draft({ name: value('x'), hidden: value('x') }),
        {},
        runtime,
        'UTC',
        'ru',
      ).issues,
    ).toHaveLength(2);
  });
  it('requires fields without inventing initial values', () => {
    const restricted = object([field('name', 'short_text', { required: true })]);
    restricted.valuesSchemas.create.required = ['name'];
    expect(compileDraft(restricted, {}, undefined, runtime, 'UTC', 'ru').issues).toEqual([
      { field: 'name', code: 'required' },
    ]);
  });
  it('keeps the actual length error instead of adding a contradictory required error', () => {
    const model = object([
      field('password', 'short_text', { required: true, config: { minLength: 14 } }),
    ]);
    model.valuesSchemas.create.required = ['password'];
    expect(
      compileDraft(model, { password: value('12345678') }, undefined, runtime, 'UTC', 'ru').issues,
    ).toEqual([{ field: 'password', code: 'invalidLength' }]);
  });
  it('refuses a prototype key absent from the writable schema', () => {
    const descriptor = object([field('constructor')]);
    descriptor.valuesSchemas.patch.properties = {};
    expect(
      compileDraft(descriptor, draft({ constructor: value('x') }), {}, runtime, 'UTC', 'en').issues,
    ).toHaveLength(1);
  });
  it('exact decimal codec rejects binary-float and exponent inputs', () => {
    const codec = new DecimalHandler();
    expect(codec.fromInput('0,010')).toBe('0.010');
    expect(() => codec.fromInput('1e6')).toThrow();
    expect(() => codec.fromInput(true)).toThrow();
  });
  it('integer codec rejects unsafe integers', () => {
    const codec = new IntegerHandler();
    const context = { field: field('n', 'integer'), timeZone: 'UTC', locale: 'en' };
    expect(() => codec.fromInput('9007199254740992', context)).toThrow();
  });
  it('array comparison preserves ordering', () => {
    expect(sameValue(['a', 'b'], ['b', 'a'])).toBe(false);
  });
});

describe('field presence and operation-scoped requiredness', () => {
  it('allows a required-field exception on create and patch, then requires it again', () => {
    const condition = [{ field: 'active', op: 'eq' as const, value: true }];
    const model = object([
      field('active', 'boolean'),
      field('detail', 'short_text', { required: true, rules: { required: condition } }),
    ]);
    for (const original of [undefined, { active: false, detail: 'Saved' }]) {
      expect(
        compileDraft(
          model,
          { active: value(true), detail: value('') },
          original,
          runtime,
          'UTC',
          'en',
          'form',
        ),
      ).toEqual({ values: { active: true, detail: null }, issues: [] });
    }
    expect(
      compileDraft(
        model,
        { active: value(false) },
        { active: true, detail: null },
        runtime,
        'UTC',
        'en',
        'form',
      ).issues,
    ).toEqual([{ field: 'detail', code: 'required' }]);
  });
  it('defers an unloaded required link on PATCH and rejects an explicitly empty membership', () => {
    const model = object([
      field('name'),
      field('links', 'relation_many', {
        rules: { required: [{ field: 'name', op: 'eq', value: 'Require' }] },
      }),
    ]);
    const update = { name: value('Require') };
    expect(compileDraft(model, update, { name: 'Optional' }, runtime, 'UTC', 'en').issues).toEqual(
      [],
    );
    expect(
      compileDraft(
        model,
        { ...update, links: value('[]') },
        { name: 'Optional' },
        runtime,
        'UTC',
        'en',
      ).issues,
    ).toEqual([{ field: 'links', code: 'required' }]);
  });
  it('validates conditional rules against final merged values and permits unchanged locked values', () => {
    const condition = [{ field: 'active', op: 'eq' as const, value: true }];
    const model = object([
      field('active', 'boolean'),
      field('detail', 'short_text', {
        editability: 'read_only',
        rules: { required: condition, editable: condition },
      }),
    ]);
    const original = { active: false, detail: null };
    expect(
      compileDraft(model, { active: value(true) }, original, runtime, 'UTC', 'en').issues,
    ).toEqual([{ field: 'detail', code: 'required' }]);
    expect(
      compileDraft(
        model,
        { active: value(true), detail: value('Filled') },
        original,
        runtime,
        'UTC',
        'en',
      ),
    ).toEqual({ values: { active: true, detail: 'Filled' }, issues: [] });
    expect(
      compileDraft(model, { detail: value('Changed') }, original, runtime, 'UTC', 'en').issues,
    ).toEqual([{ field: 'detail', code: 'notEditable' }]);
    expect(
      compileDraft(
        model,
        { detail: value('Saved') },
        { active: false, detail: 'Saved' },
        runtime,
        'UTC',
        'en',
      ),
    ).toEqual({ values: {}, issues: [] });
    expect(
      compileDraft(model, { active: value(true) }, original, runtime, 'UTC', 'en', 'preview')
        .issues,
    ).toEqual([]);
    expect(
      compileDraft(model, { active: value(true) }, undefined, runtime, 'UTC', 'en').issues,
    ).toEqual([{ field: 'detail', code: 'required' }]);
  });
  it.each(['short_text', 'integer', 'decimal', 'date', 'enum', 'url'])(
    'clears optional %s and rejects empty required input',
    (type) => {
      const optional = object([field('value', type)]);
      expect(
        compileDraft(optional, { value: value('') }, { value: 'old' }, runtime, 'UTC', 'en'),
      ).toEqual({ values: { value: null }, issues: [] });
      optional.fields[0]!.required = true;
      expect(
        compileDraft(optional, { value: value('') }, { value: null }, runtime, 'UTC', 'en').issues,
      ).toEqual([{ field: 'value', code: 'required' }]);
    },
  );
  it('checks old missing values on full form save, while a partial edit may omit them', () => {
    const model = object([field('name'), field('missing', 'integer', { required: true })]);
    const original = { name: 'old', missing: null };
    expect(
      compileDraft(model, { name: value('new') }, original, runtime, 'UTC', 'en').issues,
    ).toEqual([]);
    expect(
      compileDraft(model, { name: value('new') }, original, runtime, 'UTC', 'en', 'form').issues,
    ).toEqual([{ field: 'missing', code: 'required' }]);
    delete model.valuesSchemas.patch.properties['missing'];
    expect(
      compileDraft(model, { name: value('new') }, original, runtime, 'UTC', 'en', 'form').issues,
    ).toEqual([]);
  });
  it('requires create-only input at creation, but ignores historical null on edit', () => {
    const model = object([
      field('code', 'short_text', { required: true, editability: 'read_only_after_create' }),
    ]);
    expect(
      compileDraft(model, { code: value('') }, undefined, runtime, 'UTC', 'en').issues[0]?.code,
    ).toBe('required');
    expect(
      compileDraft(model, { code: value('X') }, undefined, runtime, 'UTC', 'en').values,
    ).toEqual({ code: 'X' });
    expect(compileDraft(model, {}, { code: null }, runtime, 'UTC', 'en', 'form').issues).toEqual(
      [],
    );
    expect(
      compileDraft(model, { code: value('X') }, { code: null }, runtime, 'UTC', 'en').issues[0]
        ?.code,
    ).toBe('notEditable');
  });
  it('keeps boolean null distinct from false and clears collections to arrays', () => {
    const model = object([field('active', 'boolean'), field('tags', 'multi_enum')]);
    expect(inputEntry(model.fields[0]!, null, runtime, 'UTC', 'en').input).toBe('');
    expect(
      compileDraft(
        model,
        { active: value(false), tags: value('') },
        undefined,
        runtime,
        'UTC',
        'en',
      ).values,
    ).toEqual({ active: false, tags: [] });
  });
});
