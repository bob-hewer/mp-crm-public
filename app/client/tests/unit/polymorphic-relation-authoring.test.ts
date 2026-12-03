import { describe, expect, it } from 'vitest';
import {
  relationSourceSchema,
  type ConfigurationBundle,
  type RelationSource,
} from '@platform/configuration/application/contracts';
import {
  addRelation,
  updateRelation,
  setRelationArchived,
} from '@platform/configuration/application/source-operations';
import {
  relationEndpointRows,
  uniqueRelationKey,
} from '@platform/configuration/application/relation-authoring';
import { calculationPathChoices } from '@platform/configuration/application/calculation-paths';
import { relationValue } from '@core/relations/relation-values';
import type { RelationDescriptor } from '@core/metadata/contracts';

function source(): ConfigurationBundle {
  return {
    formatVersion: 1,
    entities: ['ServiceItem', 'Order', 'Project', 'Group'].map((key) => ({
      formatVersion: 2,
      key,
      titleField: 'name',
      fields: {
        name: { type: 'short_text' },
        amount: { type: 'decimal', config: { precision: 2 } },
      },
    })),
    layouts: [],
    navigation: null,
    translations: {},
  };
}

function definition(kind: RelationSource['kind'] = 'polymorphic_to_one'): RelationSource {
  return {
    kind,
    sourceField: 'context',
    allowedTargets: ['Order', 'Project'],
    targetEndpoints: {
      Order: { key: 'services', field: 'serviceItems' },
      Project: { key: 'work', field: 'items' },
    },
  };
}

describe('native polymorphic inverse authoring', () => {
  it('keeps an inverse-free polymorphic relation source-only', () => {
    const link = relationSourceSchema.parse({
      kind: 'polymorphic_to_many',
      sourceField: 'contexts',
      allowedTargets: ['Order', 'Project'],
      inverseGeneration: 'none',
    });
    const result = addRelation(source(), 'ServiceItem', 'contexts', link);
    expect(result.entities[0]!.relations?.['contexts']?.inverseGeneration).toBe('none');
    expect(result.entities[0]!.fields['contexts']?.type).toBe('relation_many');
    expect(result.entities[1]!.fields['serviceItems']).toBeUndefined();
    expect(result.entities[2]!.fields['serviceItems']).toBeUndefined();
    expect(relationEndpointRows(result, 'Order')).toEqual([
      expect.objectContaining({ ownerKey: 'ServiceItem', reverse: true, field: undefined }),
    ]);
  });

  it('creates concrete collection fields on every target while preserving one canonical relation', () => {
    const before = source();
    const result = addRelation(before, 'ServiceItem', 'context', definition());
    expect(result.entities[1]!.fields['serviceItems']).toEqual({
      type: 'relation_many',
      storage: 'relation',
    });
    expect(result.entities[2]!.fields['items']).toEqual({
      type: 'relation_many',
      storage: 'relation',
    });
    expect(result.entities[1]!.relations).toBeUndefined();
    expect(before.entities[1]!.fields['serviceItems']).toBeUndefined();
    expect(relationEndpointRows(result, 'Order')[0]).toMatchObject({
      ownerKey: 'ServiceItem',
      key: 'context',
      sideKey: 'services',
      field: 'serviceItems',
      otherField: 'context',
      relatedObjects: ['ServiceItem'],
      many: true,
      reverse: true,
    });
    expect(relationEndpointRows(result, 'Project')[0]).toMatchObject({
      sideKey: 'work',
      field: 'items',
    });
  });

  it('upgrades missing endpoints without renaming or removing existing endpoint identities', () => {
    const before = addRelation(source(), 'ServiceItem', 'context', {
      ...definition(),
      targetEndpoints: { Order: { key: 'services', field: 'serviceItems' } },
    });
    const result = updateRelation(before, 'ServiceItem', 'context', {
      targetEndpoints: definition().targetEndpoints,
    });
    expect(result.entities[2]!.fields['items']?.type).toBe('relation_many');
    for (const targetEndpoints of [
      { Order: { key: 'renamed', field: 'serviceItems' } },
      { Order: { key: 'services', field: 'renamed' } },
      {},
    ] as NonNullable<RelationSource['targetEndpoints']>[])
      expect(() => updateRelation(before, 'ServiceItem', 'context', { targetEndpoints })).toThrow();
    expect(() =>
      updateRelation(before, 'ServiceItem', 'context', { allowedTargets: ['Project'] }),
    ).toThrow();
    expect(before.entities[2]!.fields['items']).toBeUndefined();
  });

  it('locks existing static inverse keys but permits adding a previously absent description', () => {
    const before = addRelation(source(), 'ServiceItem', 'order', {
      kind: 'many_to_one',
      sourceField: 'order',
      target: 'Order',
    });
    const result = updateRelation(before, 'ServiceItem', 'order', { targetKey: 'services' });
    expect(() =>
      updateRelation(result, 'ServiceItem', 'order', { targetKey: 'renamed' }),
    ).toThrow();
    expect(() => updateRelation(result, 'ServiceItem', 'order', { targetKey: null })).toThrow();
  });

  it('reserves per-target keys and fields including tombstones and rejects invalid target maps', () => {
    const before = addRelation(source(), 'ServiceItem', 'context', {
      ...definition(),
      deleted: true,
      archived: true,
    });
    expect(uniqueRelationKey(before, 'Order', 'services')).toBe('services2');
    for (const targetEndpoints of [
      { Order: { key: 'services', field: 'another' } },
      { Order: { key: 'another', field: 'serviceItems' } },
      { Group: { key: 'services', field: 'serviceItems' } },
    ] as NonNullable<RelationSource['targetEndpoints']>[])
      expect(() =>
        addRelation(before, 'Project', 'context', {
          kind: 'polymorphic_to_many',
          sourceField: 'context',
          allowedTargets: ['Order'],
          targetEndpoints,
        }),
      ).toThrow();
    expect(() =>
      addRelation(source(), 'Order', 'orders', {
        kind: 'polymorphic_to_many',
        sourceField: 'orders',
        allowedTargets: ['Order'],
        targetEndpoints: { Order: { key: 'orders', field: 'orders' } },
      }),
    ).toThrow();
  });

  it('archives every inverse field and permits certified optional Group inverse fields', () => {
    const before = addRelation(source(), 'ServiceItem', 'context', {
      ...definition(),
      allowedTargets: ['Order', 'Project', 'Group'],
      targetEndpoints: {
        ...definition().targetEndpoints,
        Group: { key: 'services', field: 'serviceItems' },
      },
    });
    expect(before.entities[3]!.fields['serviceItems']?.type).toBe('relation_many');
    const result = setRelationArchived(before, 'ServiceItem', 'context', true);
    expect(
      result.entities.map((entity) =>
        Object.values(entity.fields)
          .filter((field) => field.storage === 'relation')
          .every((field) => field.archived),
      ),
    ).toEqual([true, true, true, true]);
    expect(before.entities[1]!.fields['serviceItems']?.archived).toBeUndefined();
  });
  it('keeps newly added inverse fields in the lifecycle state of an archived relation', () => {
    const before = setRelationArchived(
      addRelation(source(), 'ServiceItem', 'context', { ...definition(), targetEndpoints: {} }),
      'ServiceItem',
      'context',
      true,
    );
    const result = updateRelation(before, 'ServiceItem', 'context', {
      targetEndpoints: definition().targetEndpoints,
    });
    expect(result.entities[1]!.fields['serviceItems']?.archived).toBe(true);
    expect(result.entities[2]!.fields['items']?.archived).toBe(true);
    expect(before.entities[1]!.fields['serviceItems']).toBeUndefined();
  });
});

describe('directional polymorphic consumers', () => {
  it('projects generated managed endpoints when their targets are supplied by publication', () => {
    const bundle = source();
    const task = bundle.entities[0]!;
    task.key = 'Task';
    task.serviceManaged = true;
    task.fields['contexts'] = { type: 'relation_many', storage: 'relation' };
    task.relations = {
      contexts: {
        kind: 'polymorphic_to_many',
        sourceField: 'contexts',
        taskContexts: true,
        targetEndpoints: { Order: { key: 'tasks', field: 'tasks' } },
      },
    };
    bundle.entities[1]!.fields['tasks'] = { type: 'relation_many', storage: 'relation' };
    expect(relationEndpointRows(bundle, 'Order')[0]).toMatchObject({
      ownerKey: 'Task',
      key: 'contexts',
      sideKey: 'tasks',
      field: 'tasks',
      relatedObjects: ['Task'],
    });
    expect(
      calculationPathChoices(bundle, task, (_object, field) => field).find(
        (item) => item.value === 'contexts.Order',
      ),
    ).toMatchObject({ many: true, targetObject: 'Order' });
    expect(
      calculationPathChoices(bundle, bundle.entities[1]!, (_object, field) => field).find(
        (item) => item.value === 'tasks.amount',
      ),
    ).toMatchObject({ many: true, type: 'decimal' });
  });
  it('serializes reverse membership as ordinary UUIDs and keeps forward identities typed', () => {
    const descriptor: RelationDescriptor = {
      sourceObject: 'ServiceItem',
      key: 'context',
      field: 'serviceItems',
      kind: 'polymorphic_to_one',
      direction: 'reverse',
      relatedObjects: ['ServiceItem'],
      cardinality: 'many',
    };
    const references = [{ objectKey: 'ServiceItem', recordId: 'service-1' }];
    expect(relationValue(references, descriptor)).toEqual(['service-1']);
    expect(
      relationValue([{ objectKey: 'Order', recordId: 'order-1' }], {
        ...descriptor,
        direction: 'forward',
        relatedObjects: ['Order'],
        cardinality: 'one',
      }),
    ).toEqual({ objectKey: 'Order', recordId: 'order-1' });
  });

  it('offers explicitly qualified forward paths and ordinary homogeneous reverse paths', () => {
    const bundle = addRelation(source(), 'ServiceItem', 'context', definition());
    const forward = calculationPathChoices(bundle, bundle.entities[0]!, (_object, field) => field);
    expect(forward.find((choice) => choice.value === 'context.Order.amount')).toMatchObject({
      type: 'decimal',
      many: false,
      targetObject: 'Order',
      config: { precision: 2 },
    });
    expect(forward.find((choice) => choice.value === 'context.Project.name')).toMatchObject({
      type: 'short_text',
      many: false,
    });
    expect(forward.some((choice) => choice.value === 'context.amount')).toBe(false);
    const inverse = calculationPathChoices(bundle, bundle.entities[1]!, (_object, field) => field);
    expect(inverse.find((choice) => choice.value === 'serviceItems.amount')).toMatchObject({
      type: 'decimal',
      many: true,
      targetObject: 'ServiceItem',
    });
    expect(inverse.find((choice) => choice.value === 'serviceItems')).toMatchObject({ many: true });
    const many = addRelation(source(), 'ServiceItem', 'context', definition('polymorphic_to_many'));
    expect(
      calculationPathChoices(many, many.entities[0]!, (_object, field) => field).find(
        (choice) => choice.value === 'context.Order',
      ),
    ).toMatchObject({ many: true });
  });

  it('follows qualified lookup configurations and counts relation hops rather than qualifier segments', () => {
    let bundle = addRelation(source(), 'ServiceItem', 'context', definition());
    bundle = addRelation(bundle, 'Order', 'project', {
      kind: 'many_to_one',
      sourceField: 'project',
      target: 'Project',
    });
    bundle.entities[0]!.fields['orderAmount'] = {
      type: 'lookup',
      config: { calculation: { path: 'context.Order.amount' } },
    };
    const choices = calculationPathChoices(bundle, bundle.entities[0]!, (_object, field) => field);
    expect(choices.find((choice) => choice.value === 'orderAmount')).toMatchObject({
      type: 'decimal',
      config: { precision: 2 },
    });
    expect(choices.find((choice) => choice.value === 'context.Order.project.amount')).toMatchObject(
      { type: 'decimal', many: false, targetObject: 'Project' },
    );
  });
});
