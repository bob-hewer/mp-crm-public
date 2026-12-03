import { LocalizedError } from '@core/i18n/localized-error';
import type { ConfigurationBundle, EntitySource } from './contracts';
import {
  addRelation,
  authoredFieldLabel,
  copyEntities,
  copyEntityTranslation,
} from './source-operations';
import { relationSideKey, uniqueRelationField, uniqueRelationKey } from './relation-authoring';

/** Ownership uses a canonical source endpoint; inverse and one-to-one links are not defaults. */
export function ownershipChoices(entity: EntitySource): string[] {
  return Object.values(entity.relations ?? {})
    .filter((relation) => {
      const field = entity.fields[relation.sourceField];
      return (
        relation.kind === 'many_to_one' &&
        relation.target === 'User' &&
        !relation.archived &&
        !relation.deleted &&
        field?.type === 'relation' &&
        !field.archived &&
        !field.deleted
      );
    })
    .map((relation) => relation.sourceField);
}

/** One bundle publication owns the field, relation, label and access mapping together. */
export function setObjectOwnership(
  bundle: ConfigurationBundle,
  objectKey: string,
  enabled: boolean,
  localeKey: string,
  fieldKey?: string,
): ConfigurationBundle {
  const original = bundle.entities.find((entity) => entity.key === objectKey);
  if (!original) throw new LocalizedError('settingsObjectNotFound');
  const current = original.access?.ownerField;
  if (enabled === Boolean(current) && (!enabled || !fieldKey || fieldKey === current))
    return bundle;
  if (
    original.persistence === 'system' ||
    original.serviceManaged ||
    original.archived ||
    original.deleted
  )
    throw new LocalizedError('settingsThisObjectSAssignmentSettingsAreSystem');
  if (enabled && current)
    throw new LocalizedError('settingsDisableTheCurrentAssignmentSettingBeforeSelecting');

  let next = copyEntities(bundle, objectKey);
  let entity = next.entities.find((item) => item.key === objectKey)!;
  if (!enabled) {
    const access = { ...entity.access };
    delete access.ownerField;
    if (Object.keys(access).length) entity.access = access;
    else delete entity.access;
    return next;
  }

  const users = bundle.entities.find(
    (item) => item.key === 'User' && !item.archived && !item.deleted,
  );
  if (!users) throw new LocalizedError('settingsTheUserObjectIsUnavailable');
  const choices = ownershipChoices(original);
  const existing = fieldKey ?? choices.find((key) => /^assignee\d*$/.test(key));
  if (existing) {
    if (!choices.includes(existing))
      throw new LocalizedError('settingsSelectAnActiveManyToOneRelation');
    entity.access = { ...entity.access, ownerField: existing };
    return next;
  }

  const field = uniqueRelationField(entity, 'assignee');
  const key = uniqueRelationKey(next, objectKey, field);
  next = addRelation(next, objectKey, key, {
    kind: 'many_to_one',
    sourceField: field,
    target: 'User',
    targetKey: uniqueRelationKey(next, 'User', relationSideKey(objectKey, true)),
  });
  entity = next.entities.find((item) => item.key === objectKey)!;
  entity.access = { ...entity.access, ownerField: field };
  const locale = Object.hasOwn(next.translations, localeKey) ? localeKey : localeKey.split('-')[0]!;
  for (const language of new Set([...Object.keys(next.translations), locale])) {
    next = copyEntityTranslation(next, language, objectKey);
    next.translations[language]!.entities[objectKey]!.fields[field] = authoredFieldLabel(
      next,
      language,
      'metadataAssignee',
    );
  }
  return next;
}
