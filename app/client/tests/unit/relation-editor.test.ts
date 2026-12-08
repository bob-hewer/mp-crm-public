import { describe, expect, it } from 'vitest';
import type { RelationDescriptor } from '@core/metadata/contracts';
import {
  relatedCreatePreset,
  relationReferences,
  relationValue,
  resolveRelationFilters,
} from '@core/relations/relation-values';
import { compileDraft, inputEntry } from '@core/forms/record-draft';
import { field, object, runtime } from './fixtures';
const relation = (key: string, many = false): RelationDescriptor => ({
  sourceObject: 'Order',
  key,
  field: key,
  kind: many ? 'many_to_many' : 'many_to_one',
  direction: 'forward',
  relatedObjects: ['Contact'],
  cardinality: many ? 'many' : 'one',
});
const id = '00000000-0000-4000-8000-000000000001';
describe('relation drafts and inherited context', () => {
  it('keeps relation edits inside the parent form payload, including explicit clearing', () => {
    const descriptor = object([field('contact', 'relation')]);
    const entry = inputEntry(descriptor.fields[0]!, id, runtime, 'UTC', 'en-US');
    expect(
      compileDraft(descriptor, { contact: entry }, undefined, runtime, 'UTC', 'en-US').values,
    ).toEqual({ contact: id });
    expect(
      compileDraft(
        descriptor,
        { contact: { state: 'value', input: 'null' } },
        { contact: id },
        runtime,
        'UTC',
        'en-US',
      ).values,
    ).toEqual({ contact: null });
  });
  it('inherits compatible one/many values without arbitrary selection', () => {
    const source = object([field('contact', 'relation')]);
    source.relations = [relation('contact')];
    const target = object([field('people', 'relation_many')]);
    target.relations = [relation('people', true)];
    expect(relatedCreatePreset(source, { contact: id }, target)).toEqual({ people: [id] });
    source.relations.push(relation('billingContact'));
    expect(relatedCreatePreset(source, { contact: id, billingContact: id }, target)).toEqual({});
    target.relations = [relation('contact')];
    target.fields = [field('contact', 'relation')];
    target.valuesSchemas.create.properties = { contact: {} };
    expect(relatedCreatePreset(source, { contact: id, billingContact: 'second' }, target)).toEqual({
      contact: id,
    });
  });
  it('does not compress multiple references into a to-one or prefill read-only fields', () => {
    const source = object();
    source.relations = [relation('contact', true)];
    const target = object([field('contact', 'relation')]);
    target.relations = [relation('contact')];
    expect(relatedCreatePreset(source, { contact: [id, 'second'] }, target)).toEqual({});
    target.fields[0]!.uiEditable = false;
    expect(relatedCreatePreset(source, { contact: [id] }, target)).toEqual({});
  });
  it('retains polymorphic object identity and empty cardinality semantics', () => {
    const poly = {
      ...relation('parent'),
      kind: 'polymorphic_to_one',
      relatedObjects: ['Contact', 'Project'],
    };
    expect(
      relationValue(relationReferences({ objectKey: 'Project', recordId: id }, poly), poly),
    ).toEqual({ objectKey: 'Project', recordId: id });
    const many: RelationDescriptor = {
      ...poly,
      kind: 'polymorphic_to_many',
      cardinality: 'many',
    };
    const contexts = [
      { objectKey: 'Project', recordId: id },
      { objectKey: 'Contact', recordId: id },
    ];
    expect(relationValue(relationReferences(contexts, many), many)).toEqual(contexts);
    expect(relationValue([], many)).toEqual([]);
    expect(relationValue([], relation('contacts', true))).toEqual([]);
    expect(relationValue([], relation('contact'))).toBeNull();
  });
  it('resolves nested dynamic filters and fails closed for unavailable source values', () => {
    expect(
      resolveRelationFilters(
        [{ logic: 'or', filters: [{ field: 'status', op: 'eq', value: { $field: 'status' } }] }],
        { status: 'paid' },
      ),
    ).toEqual([{ logic: 'or', filters: [{ field: 'status', op: 'eq', value: 'paid' }] }]);
    expect(() =>
      resolveRelationFilters([{ field: 'status', op: 'eq', value: { $field: 'hidden' } }], {}),
    ).toThrow();
  });
  it('resolves a relation filter from the linked draft field', () => {
    const filters = [{ field: 'order', op: 'has', value: { $field: 'payment.order' } }] as const;
    const ownerOrder = { objectKey: 'Order', recordId: id };
    expect(
      resolveRelationFilters([...filters], {}, [], (path) =>
        path === 'payment.order' ? ownerOrder : undefined,
      ),
    ).toEqual([{ field: 'order', op: 'has', value: ownerOrder }]);
  });
  it('keeps polymorphic inverse edits and inherited drafts in the ordinary UUID collection shape', () => {
    const source = object([field('services', 'relation_many')]);
    source.relations = [
      {
        ...relation('context', true),
        field: 'services',
        sourceObject: 'ServiceItem',
        kind: 'polymorphic_to_one',
        direction: 'reverse',
        relatedObjects: ['ServiceItem'],
      },
    ];
    const selected = relationValue(
      [{ objectKey: 'ServiceItem', recordId: id }],
      source.relations[0]!,
    );
    const entry = inputEntry(source.fields[0]!, selected, runtime, 'UTC', 'en-US');
    expect(
      compileDraft(source, { services: entry }, undefined, runtime, 'UTC', 'en-US').values,
    ).toEqual({ services: [id] });
    const target = object([field('items', 'relation_many')]);
    target.relations = [{ ...source.relations[0]!, field: 'items' }];
    expect(relatedCreatePreset(source, { services: [id] }, target)).toEqual({ items: [id] });
  });
});
