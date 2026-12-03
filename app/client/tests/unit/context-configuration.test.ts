import { describe, expect, it } from 'vitest';
import {
  contextEntity,
  relationDefinition,
} from '@platform/configuration/application/context-configuration';
import { bundle } from './fixtures';

it('opens existing extension fields on a managed object only through its layout editor', () => {
  const task = {
    ...bundle.entities[0]!,
    key: 'Task',
    serviceManaged: true,
    fields: {
      packaged: { type: 'short_text' },
      extension: { type: 'short_text' },
    },
  };
  const source = { ...bundle, entities: [task] };
  const field = { kind: 'field' as const, objectKey: 'Task', key: 'extension' };
  const catalogue = { Task: ['packaged'] };
  expect(contextEntity(source, field, catalogue)).toBeUndefined();
  expect(contextEntity(source, { ...field, layoutField: true })).toBeUndefined();
  expect(contextEntity(source, { ...field, layoutField: true }, catalogue)).toBe(task);
  expect(
    contextEntity(source, { ...field, key: 'packaged', layoutField: true }, catalogue),
  ).toBeUndefined();
  expect(contextEntity(source, { ...field, kind: 'object', layoutField: true }, catalogue)).toBe(
    task,
  );
  expect(
    contextEntity(source, { kind: 'object', objectKey: 'Task', create: true }, catalogue),
  ).toBeUndefined();
});

it('opens selectively editable protected fields and implicit audit settings on a managed object', () => {
  const task = {
    ...bundle.entities[0]!,
    key: 'Task',
    serviceManaged: true,
    fields: { completed: { type: 'boolean' } },
  };
  const capabilities = {
    envelopeFields: { createdAt: { type: 'datetime', storage: 'envelope' as const } },
    fieldSettingsPolicy: {
      '*': { createdAt: { allowedPaths: ['showInFeed'] } },
      Task: { completed: { allowedPaths: ['showInFeed'] } },
    },
  };
  for (const key of ['createdAt', 'completed'])
    expect(
      contextEntity(
        { ...bundle, entities: [task] },
        { kind: 'field', objectKey: 'Task', key },
        { Task: ['completed'] },
        capabilities,
      ),
    ).toBe(task);
  expect(
    contextEntity(
      { ...bundle, entities: [task] },
      { kind: 'field', objectKey: 'Task', key: 'missing' },
      { Task: ['completed'] },
      capabilities,
    ),
  ).toBeUndefined();
});

describe('contextual relationship settings', () => {
  const source = {
    ...bundle.entities[0]!,
    key: 'Event',
    relations: {
      venueLink: {
        kind: 'many_to_one' as const,
        sourceField: 'venue',
        target: 'Venue',
        targetField: 'events',
      },
    },
  };
  const target = { ...source, key: 'Venue', relations: {} };
  const configuration = { ...bundle, entities: [target, source] };

  it.each([
    ['Event', 'venue'],
    ['Venue', 'events'],
    ['Event', 'venueLink'],
  ])('opens the source definition for %s.%s', (entity, field) => {
    expect(relationDefinition(configuration, entity, field)).toEqual({
      entity: source,
      key: 'venueLink',
    });
  });

  it('does not open another relation when the endpoint is missing', () => {
    expect(relationDefinition(configuration, 'Venue', 'venue')).toBeUndefined();
  });

  it('resolves an explicit inverse relation key even without an inverse field', () => {
    const owner = {
      ...source,
      relations: {
        venueLink: {
          kind: 'many_to_one' as const,
          sourceField: 'venue',
          target: 'Venue',
          targetKey: 'bookings',
        },
      },
    };
    expect(
      relationDefinition({ ...configuration, entities: [target, owner] }, 'Venue', 'bookings'),
    ).toEqual({
      entity: owner,
      key: 'venueLink',
    });
  });
  it.each(['events', 'bookings'])(
    'resolves the per-target polymorphic inverse %s on its canonical owner',
    (field) => {
      const owner = {
        ...source,
        relations: {
          venueLink: {
            kind: 'polymorphic_to_one' as const,
            sourceField: 'venue',
            allowedTargets: ['Venue'],
            targetEndpoints: { Venue: { key: 'bookings', field: 'events' } },
          },
        },
      };
      expect(
        relationDefinition({ ...configuration, entities: [target, owner] }, 'Venue', field),
      ).toEqual({ entity: owner, key: 'venueLink' });
    },
  );
});
