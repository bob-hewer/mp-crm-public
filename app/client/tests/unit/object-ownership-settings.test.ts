import { describe, expect, it } from 'vitest';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import {
  ownershipChoices,
  setObjectOwnership,
} from '@platform/configuration/application/ownership-settings';

function source(): ConfigurationBundle {
  return {
    formatVersion: 1,
    entities: [
      {
        formatVersion: 2,
        key: 'Contact',
        persistence: 'physical',
        titleField: 'name',
        fields: { name: { type: 'short_text' } },
      },
      {
        formatVersion: 2,
        key: 'User',
        persistence: 'system',
        titleField: 'username',
        fields: { username: { type: 'short_text' } },
      },
    ],
    layouts: [],
    navigation: null,
    translations: { ru: { common: {}, entities: {} }, en: { common: {}, entities: {} } },
  };
}

describe('object ownership configuration', () => {
  it('creates one optional source relation and localizes its label without adding a User field', () => {
    const original = source();
    const next = setObjectOwnership(original, 'Contact', true, 'ru-RU');
    expect(next.entities[0]).toMatchObject({
      fields: { assignee: { type: 'relation', storage: 'relation' } },
      relations: {
        assignee: {
          kind: 'many_to_one',
          sourceField: 'assignee',
          target: 'User',
          targetKey: 'contacts',
        },
      },
      access: { ownerField: 'assignee' },
    });
    expect(next.translations.ru?.entities.Contact?.fields.assignee).toBe('Ответственный');
    expect(next.translations.en?.entities.Contact?.fields.assignee).toBe('Assignee');
    expect(next.entities[1]).toEqual(original.entities[1]);
    expect(next.layouts).toEqual(original.layouts);
    expect(original.entities[0]?.fields).toEqual({ name: { type: 'short_text' } });
    expect(setObjectOwnership(next, 'Contact', true, 'ru')).toEqual(next);
  });

  it('reuses the chosen existing User relation without renaming fields or replacing settings', () => {
    const original = source();
    const contact = original.entities[0]!;
    contact.fields.manager = {
      type: 'relation',
      storage: 'relation',
      config: { allowCreate: false },
    };
    contact.relations = {
      staffLink: { kind: 'many_to_one', sourceField: 'manager', target: 'User' },
    };
    original.translations.ru!.entities.Contact = { fields: { manager: 'Куратор' } };
    const next = setObjectOwnership(original, 'Contact', true, 'ru', 'manager');
    expect(next.entities[0]?.access).toEqual({ ownerField: 'manager' });
    expect(next.entities[0]?.fields).toEqual(contact.fields);
    expect(next.entities[0]?.relations).toEqual(contact.relations);
    expect(next.translations).toEqual(original.translations);
  });

  it('preserves group assignment and existing field and relation collisions while generating defaults', () => {
    const original = source();
    const contact = original.entities[0]!;
    contact.fields.assignee = { type: 'short_text' };
    contact.access = { groupField: 'team' };
    contact.fields.team = { type: 'relation' };
    contact.relations = {
      assignee2: { kind: 'many_to_one', sourceField: 'team', target: 'Group' },
    };
    original.entities.push({
      formatVersion: 2,
      key: 'Group',
      persistence: 'system',
      titleField: 'name',
      fields: { name: { type: 'short_text' } },
    });
    const next = setObjectOwnership(original, 'Contact', true, 'ru');
    expect(next.entities[0]?.access).toEqual({ ownerField: 'assignee2', groupField: 'team' });
    expect(next.entities[0]?.fields.assignee).toEqual({ type: 'short_text' });
    expect(next.entities[0]?.relations?.assignee2).toEqual(contact.relations.assignee2);
    const ownedRelations = Object.entries(next.entities[0]?.relations ?? {}).filter(
      ([, relation]) => relation.sourceField === 'assignee2',
    );
    expect(ownedRelations).toHaveLength(1);
    expect(ownedRelations[0]?.[0]).not.toBe('assignee2');
    expect(ownedRelations[0]?.[1]).toMatchObject({ kind: 'many_to_one', target: 'User' });
  });

  it('disables only the ownership mapping and reuses the preserved field on reenable', () => {
    const enabled = setObjectOwnership(source(), 'Contact', true, 'ru');
    const disabled = setObjectOwnership(enabled, 'Contact', false, 'ru');
    expect(disabled.entities[0]?.access?.ownerField).toBeUndefined();
    expect(disabled.entities[0]?.fields).toEqual(enabled.entities[0]?.fields);
    expect(disabled.entities[0]?.relations).toEqual(enabled.entities[0]?.relations);
    expect(disabled.translations).toEqual(enabled.translations);
    expect(setObjectOwnership(disabled, 'Contact', true, 'ru')).toEqual(enabled);
  });

  it('reserves a removed relation description when ownership is enabled again', () => {
    const disabled = setObjectOwnership(
      setObjectOwnership(source(), 'Contact', true, 'ru'),
      'Contact',
      false,
      'ru',
    );
    const contact = disabled.entities[0]!;
    contact.fields.assignee = { ...contact.fields.assignee!, archived: true, deleted: true };
    contact.relations!.assignee = {
      ...contact.relations!.assignee!,
      archived: true,
      deleted: true,
    };
    const next = setObjectOwnership(disabled, 'Contact', true, 'ru');
    expect(next.entities[0]?.access?.ownerField).toBe('assignee2');
    expect(next.entities[0]?.relations?.assignee2).toMatchObject({
      sourceField: 'assignee2',
      target: 'User',
      targetKey: 'contacts2',
    });
    expect(next.entities[0]?.relations?.assignee).toEqual(contact.relations!.assignee);
    expect(next.entities[0]?.fields.assignee).toEqual(contact.fields.assignee);
  });

  it('excludes inverse, archived and non-user fields from choices and rejects an invalid explicit selection', () => {
    const original = source();
    const contact = original.entities[0]!;
    contact.fields.peer = { type: 'relation' };
    contact.fields.old = { type: 'relation', archived: true };
    contact.fields.inverse = { type: 'relation' };
    contact.relations = {
      peer: { kind: 'many_to_one', sourceField: 'peer', target: 'Contact' },
      old: { kind: 'many_to_one', sourceField: 'old', target: 'User', archived: true },
    };
    expect(ownershipChoices(contact)).toEqual([]);
    for (const key of ['peer', 'old', 'inverse', 'missing'])
      expect(() => setObjectOwnership(original, 'Contact', true, 'ru', key)).toThrow(
        'settingsSelectAnActiveManyToOneRelation',
      );
    expect(contact.access).toBeUndefined();
  });

  it('does not replace a custom applied owner or disable a managed object', () => {
    const enabled = setObjectOwnership(source(), 'Contact', true, 'ru');
    expect(() => setObjectOwnership(enabled, 'Contact', true, 'ru', 'other')).toThrow(
      'settingsDisableTheCurrentAssignmentSettingBeforeSelecting',
    );
    enabled.entities[0]!.serviceManaged = true;
    expect(() => setObjectOwnership(enabled, 'Contact', false, 'ru')).toThrow(
      'settingsThisObjectSAssignmentSettingsAreSystem',
    );
    expect(enabled.entities[0]?.access).toEqual({ ownerField: 'assignee' });
  });
});
