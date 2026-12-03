import { LocalizedError } from '@core/i18n/localized-error';
import { factoryLabels } from '@core/i18n/factory-labels';
import { describe, expect, it } from 'vitest';
import {
  bundleSchema,
  type ConfigurationBundle,
} from '@platform/configuration/application/contracts';
import { addRelation, updateRelation } from '@platform/configuration/application/source-operations';
import {
  relationEndpointRows,
  relationSideKey,
  uniqueRelationKey,
  uniqueRelationField,
} from '@platform/configuration/application/relation-authoring';

function source(): ConfigurationBundle {
  return {
    formatVersion: 1,
    entities: ['Order', 'Contact', 'ServiceItem'].map((key) => ({
      formatVersion: 2,
      key,
      titleField: 'name',
      fields: { name: { type: 'short_text' } },
    })),
    layouts: [],
    navigation: null,
    translations: {},
  };
}

describe('relation source endpoint ownership', () => {
  it('derives stable keys from PascalCase and lowerCamel keys', () => {
    expect(relationSideKey('ServiceItem', false)).toBe('serviceItem');
    expect(relationSideKey('serviceItem', true)).toBe('serviceItems');
    expect(relationSideKey('APIClient', false)).toBe('apiClient');
  });
  it('rejects reusing a field already bound to another relation', () => {
    const bundle = addRelation(source(), 'Order', 'contact', {
      kind: 'many_to_one',
      sourceField: 'contact',
      target: 'Contact',
      targetField: 'orders',
    });
    expect(() =>
      addRelation(bundle, 'Order', 'anotherContact', {
        kind: 'many_to_one',
        sourceField: 'contact',
        target: 'Contact',
      }),
    ).toThrow();
    expect(() =>
      addRelation(bundle, 'ServiceItem', 'contact', {
        kind: 'many_to_one',
        sourceField: 'contact',
        target: 'Contact',
        targetField: 'orders',
      }),
    ).toThrow();
    expect(Object.keys(bundle.entities[0]!.relations!)).toEqual(['contact']);
  });

  it('reserves reverse aliases against outgoing and archived reverse relation keys', () => {
    let bundle = addRelation(source(), 'Order', 'contact', {
      kind: 'many_to_one',
      sourceField: 'contact',
      target: 'Contact',
      targetKey: 'orders',
      archived: true,
    });
    expect(() =>
      addRelation(bundle, 'ServiceItem', 'contact', {
        kind: 'many_to_one',
        sourceField: 'contact',
        target: 'Contact',
        targetKey: 'orders',
      }),
    ).toThrow();
    expect(() =>
      addRelation(bundle, 'Contact', 'orders', {
        kind: 'many_to_one',
        sourceField: 'purchase',
        target: 'Order',
      }),
    ).toThrow();
    bundle = addRelation(bundle, 'Contact', 'serviceItems', {
      kind: 'one_to_many',
      sourceField: 'serviceItems',
      target: 'ServiceItem',
    });
    expect(() =>
      addRelation(bundle, 'Order', 'otherContact', {
        kind: 'many_to_one',
        sourceField: 'otherContact',
        target: 'Contact',
        targetKey: 'serviceItems',
      }),
    ).toThrow();
  });

  it('does not bind both ends of a self relation to the same field', () => {
    expect(() =>
      addRelation(source(), 'Order', 'orders', {
        kind: 'many_to_many',
        sourceField: 'orders',
        target: 'Order',
        targetField: 'orders',
      }),
    ).toThrow();
  });

  it('keeps reverse descriptions independent from inverse fields', () => {
    const before = source();
    const result = addRelation(before, 'Order', 'customer', {
      kind: 'many_to_one',
      sourceField: 'contact',
      target: 'Contact',
      targetKey: 'purchases',
    });
    expect(result.entities[0]!.relations?.['customer']).toEqual({
      kind: 'many_to_one',
      sourceField: 'contact',
      target: 'Contact',
      targetKey: 'purchases',
    });
    expect(result.entities[1]!.fields).toEqual({ name: { type: 'short_text' } });
    expect(before.entities[0]!.relations).toBeUndefined();
  });

  it('decodes nullable static aliases but rejects an explicit alias property on polymorphic links', () => {
    const value = source();
    const parsed = bundleSchema.parse({
      ...value,
      entities: value.entities.map((entity) =>
        entity.key === 'Order'
          ? {
              ...entity,
              relations: {
                contact: {
                  kind: 'many_to_one',
                  sourceField: 'contact',
                  target: 'Contact',
                  targetKey: null,
                  targetField: 'orders',
                },
              },
            }
          : entity,
      ),
    });
    expect(relationEndpointRows(parsed, 'Contact')[0]!.sideKey).toBe('orders');
    expect(() =>
      addRelation(value, 'Order', 'contexts', {
        kind: 'polymorphic_to_one',
        sourceField: 'contexts',
        allowedTargets: ['Contact'],
        targetKey: null,
      }),
    ).toThrow();
  });

  it('reserves existing and archived names when proposing valid numeric defaults', () => {
    const bundle = addRelation(source(), 'Order', 'contact', {
      kind: 'many_to_one',
      sourceField: 'contact',
      target: 'Contact',
      targetKey: 'orders',
      archived: true,
    });
    bundle.entities[1]!.fields['orders'] = { type: 'short_text', archived: true };
    expect(uniqueRelationKey(bundle, 'Order', 'contact')).toBe('contact2');
    expect(uniqueRelationKey(bundle, 'Contact', 'orders', ['orders2'])).toBe('orders3');
    expect(uniqueRelationField(bundle.entities[1]!, 'orders', ['orders2'])).toBe('orders3');
  });

  it('reserves deleted declarations while allowing compatible recreation of the same canonical relation', () => {
    const bundle = addRelation(source(), 'Order', 'contact', {
      kind: 'many_to_one',
      sourceField: 'contact',
      target: 'Contact',
      targetKey: 'orders',
      targetField: 'orders',
    });
    Object.assign(bundle.entities[0]!.relations!['contact']!, { deleted: true, archived: true });
    Object.assign(bundle.entities[0]!.fields['contact']!, { deleted: true, archived: true });
    Object.assign(bundle.entities[1]!.fields['orders']!, { deleted: true, archived: true });
    expect(uniqueRelationKey(bundle, 'Order', 'contact')).toBe('contact2');
    expect(uniqueRelationKey(bundle, 'Contact', 'orders')).toBe('orders2');
    expect(() =>
      addRelation(bundle, 'Order', 'anotherContact', {
        kind: 'many_to_one',
        sourceField: 'contact',
        target: 'Contact',
      }),
    ).toThrow();
    expect(() =>
      addRelation(bundle, 'ServiceItem', 'contact', {
        kind: 'many_to_one',
        sourceField: 'contact',
        target: 'Contact',
        targetField: 'orders',
      }),
    ).toThrow();
    expect(() =>
      addRelation(bundle, 'ServiceItem', 'contact', {
        kind: 'many_to_one',
        sourceField: 'contact',
        target: 'Contact',
        targetKey: 'orders',
      }),
    ).toThrow();
    const recreated = addRelation(bundle, 'Order', 'contact', {
      kind: 'many_to_one',
      sourceField: 'contact',
      target: 'Contact',
      targetKey: 'orders',
      targetField: 'orders',
    });
    expect(Object.keys(recreated.entities[0]!.relations!)).toEqual(['contact']);
    expect(recreated.entities[0]!.relations!['contact']!.deleted).toBeUndefined();
    expect(recreated.entities[0]!.fields['contact']).toMatchObject({
      type: 'relation',
      deleted: false,
      archived: false,
    });
    expect(recreated.entities[1]!.fields['orders']).toMatchObject({
      type: 'relation_many',
      deleted: false,
      archived: false,
    });
  });

  it('projects both self endpoints and fieldless polymorphic incoming descriptions', () => {
    let bundle = addRelation(source(), 'Order', 'parent', {
      kind: 'many_to_one',
      sourceField: 'parent',
      target: 'Order',
      targetKey: 'children',
      targetField: 'children',
    });
    bundle = addRelation(bundle, 'ServiceItem', 'contexts', {
      kind: 'polymorphic_to_one',
      sourceField: 'contexts',
      allowedTargets: ['Order', 'Contact'],
      archived: true,
    });
    const rows = relationEndpointRows(bundle, 'Order');
    expect(
      rows.map(({ ownerKey, key, reverse, sideKey, field, kind, relatedObjects }) => ({
        ownerKey,
        key,
        reverse,
        sideKey,
        field,
        kind,
        relatedObjects,
      })),
    ).toEqual([
      {
        ownerKey: 'Order',
        key: 'parent',
        reverse: false,
        sideKey: 'parent',
        field: 'parent',
        kind: 'many_to_one',
        relatedObjects: ['Order'],
      },
      {
        ownerKey: 'Order',
        key: 'parent',
        reverse: true,
        sideKey: 'children',
        field: 'children',
        kind: 'one_to_many',
        relatedObjects: ['Order'],
      },
      {
        ownerKey: 'ServiceItem',
        key: 'contexts',
        reverse: true,
        sideKey: 'serviceItems',
        field: undefined,
        kind: 'polymorphic_to_one',
        relatedObjects: ['ServiceItem'],
      },
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    expect(rows[2]!.relation.archived).toBe(true);
    expect(relationEndpointRows(bundle, 'Contact')[0]!.field).toBeUndefined();
  });

  it('supports additive User endpoints while protecting identity and managed field sets', () => {
    const bundle = source();
    bundle.entities.push(
      {
        formatVersion: 2,
        key: 'User',
        titleField: 'name',
        persistence: 'system',
        fields: { name: { type: 'short_text' } },
      },
      {
        formatVersion: 2,
        key: 'Group',
        titleField: 'name',
        persistence: 'system',
        fields: { name: { type: 'short_text' } },
      },
      {
        formatVersion: 2,
        key: 'Task',
        titleField: 'name',
        serviceManaged: true,
        fields: { name: { type: 'short_text' } },
      },
    );
    for (const target of ['Group', 'Task']) {
      expect(() =>
        addRelation(bundle, 'Order', 'owner', {
          kind: 'many_to_one',
          sourceField: 'owner',
          target,
          targetField: 'orders',
        }),
      ).toThrow();
    }
    const added = addRelation(bundle, 'Order', 'owner', {
      kind: 'many_to_one',
      sourceField: 'owner',
      target: 'User',
      targetKey: 'orders',
    });
    const updated = updateRelation(added, 'Order', 'owner', { targetField: 'orders' });
    expect(updated.entities.find((entity) => entity.key === 'User')!.fields['orders']).toEqual({
      type: 'relation_many',
      storage: 'relation',
    });
    expect(updated.entities[0]!.relations!['owner']).toEqual({
      kind: 'many_to_one',
      sourceField: 'owner',
      target: 'User',
      targetKey: 'orders',
      targetField: 'orders',
    });
    expect(
      added.entities.find((entity) => entity.key === 'User')!.fields['orders'],
    ).toBeUndefined();
    expect(() => updateRelation(updated, 'Order', 'owner', { targetField: 'renamed' })).toThrow();
  });
});

it('localizes a relation key conflict with the original qualified key', () => {
  const error = new LocalizedError('relationKeyOccupied', { name: 'Order.contact' });
  expect(error.format((key) => factoryLabels.en.common[key] ?? key)).toBe(
    'Relation key Order.contact is already in use.',
  );
  expect(error.format((key) => factoryLabels.ru.common[key] ?? key)).toBe(
    'Ключ связи Order.contact уже занят',
  );
});
