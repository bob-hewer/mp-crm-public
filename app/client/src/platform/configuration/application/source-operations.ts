import { factoryLabels } from '@core/i18n/factory-labels';
import { LocalizedError } from '@core/i18n/localized-error';
import { cloneJson } from '@core/value/clone-json';
import {
  type ConfigurationBundle,
  type EntitySource,
  type RelationSource,
  type FieldSource,
} from './contracts';
import type { LayoutDocument, LayoutKind } from '@core/layouts/contracts';
import { cardTitleLayout } from '@core/layouts/widget-layout';
import {
  canAddInverseRelationField,
  inverseRelationEndpoints,
  relationMany,
  validateRelationEndpoints,
} from './relation-authoring';

export function authoredFieldLabel(bundle: ConfigurationBundle, locale: string, key: string) {
  const language = locale.split('-')[0] ?? locale;
  const factory = language === 'ru' ? factoryLabels.ru : factoryLabels.en;
  return (
    bundle.translations[locale]?.common[`ui.${key}`] ??
    bundle.translations[language]?.common[`ui.${key}`] ??
    factory.common[key] ??
    key
  );
}

export function copyEntities(bundle: ConfigurationBundle, ...keys: string[]): ConfigurationBundle {
  const selected = new Set(keys);
  return {
    ...bundle,
    entities: bundle.entities.map((entity) =>
      selected.has(entity.key) ? cloneJson(entity) : entity,
    ),
  };
}
export function copyEntityTranslation(
  bundle: ConfigurationBundle,
  localeKey: string,
  entityKey: string,
): ConfigurationBundle {
  const locale = bundle.translations[localeKey] ?? { common: {}, entities: {} };
  const entry = locale.entities[entityKey] ?? { fields: {} };
  return {
    ...bundle,
    translations: {
      ...bundle.translations,
      [localeKey]: {
        ...locale,
        entities: { ...locale.entities, [entityKey]: { ...entry, fields: { ...entry.fields } } },
      },
    },
  };
}

export function uniqueFieldAllowed(field: FieldSource, composite = false): boolean {
  return (
    !field.formula?.enabled &&
    field.storage !== 'envelope' &&
    (composite || field.type !== 'relation') &&
    ![
      'string_array',
      'multi_url',
      'multi_email',
      'multi_phone',
      'multi_enum',
      'attachments',
      'relation_many',
      'parent',
      'expression',
      'lookup',
      'rollup',
    ].includes(field.type)
  );
}

export function nextUniqueIndexKey(entity: EntitySource, stem: string): string {
  const maxLength = 63 - `ix_${entity.key}_`.length;
  const prefix = `${stem}Unique`.slice(0, maxLength);
  let indexKey = prefix;
  for (let suffix = 2; entity.indexes?.some((index) => index.key === indexKey); suffix++) {
    const disambiguator = suffix.toString(36);
    if (disambiguator.length >= maxLength) throw new LocalizedError('metadataNoIndexKey');
    indexKey = `${prefix.slice(0, maxLength - disambiguator.length)}${disambiguator}`;
  }
  return indexKey;
}

export function setEntityField(
  bundle: ConfigurationBundle,
  entityKey: string,
  key: string,
  field: FieldSource,
  label: string,
  localeKey: string,
  options: { unique?: boolean } = {},
): ConfigurationBundle {
  const next = copyEntityTranslation(copyEntities(bundle, entityKey), localeKey, entityKey);
  const entity = next.entities.find((item) => item.key === entityKey);
  if (!entity) throw new LocalizedError('metadataUnknownObject');
  const unique =
    options.unique ??
    (!Object.hasOwn(entity.fields, key) && field.type === 'email' && !field.formula?.enabled
      ? true
      : undefined);
  if (unique !== undefined) {
    const indexes = entity.indexes ?? [];
    const scalarIndex = (index: NonNullable<EntitySource['indexes']>[number]) =>
      index.fields.length === 1 && index.fields[0] === key && (index.method ?? 'btree') === 'btree';
    if (!unique) {
      entity.indexes = indexes.map((index) =>
        scalarIndex(index) && index.unique ? { ...index, unique: false } : index,
      );
    } else if (indexes.some((index) => scalarIndex(index) && index.unique)) {
      // Existing field/index settings remain authoritative when nothing changed.
    } else if (indexes.some(scalarIndex)) {
      const existing = indexes.find(scalarIndex)!;
      entity.indexes = indexes.map((index) =>
        index === existing ? { ...index, unique: true } : index,
      );
    } else {
      const indexKey = nextUniqueIndexKey(entity, key);
      entity.indexes = [...indexes, { key: indexKey, fields: [key], unique: true }];
    }
  }
  const locale = (next.translations[localeKey] ??= { common: {}, entities: {} });
  const entry = (locale.entities[entityKey] ??= { fields: {} });
  const transition = field.config?.['archivePrevious'];
  if (
    field.type === 'expression' &&
    transition &&
    typeof transition === 'object' &&
    'key' in transition &&
    typeof transition.key === 'string' &&
    'type' in transition &&
    typeof transition.type === 'string' &&
    !Object.hasOwn(entity.fields, transition.key)
  ) {
    const archive = transition.key;
    entity.fields[archive] = {
      type: transition.type,
      config: transition.type === 'decimal' ? { precision: 12 } : {},
      archived: !('visible' in transition && transition.visible === true),
      editability: 'read_only',
      api: { read: true, write: false },
      presentation: { inlineEditable: false },
    };
    entry.fields[archive] = `${label}_${transition.type}`;
    field = { ...field, config: { ...field.config, archivePrevious: archive } };
  }
  entity.fields[key] = field;
  entry.fields[key] = label;
  return next;
}

export interface NewEntityInput {
  key: string;
  locale: string;
  singular: string;
  plural: string;
  titleFieldLabel: string;
  icon: string;
  color: string;
}

export function newEntity(key: string): EntitySource {
  if (!/^[A-Z][A-Za-z0-9]{0,62}$/.test(key)) throw new LocalizedError('metadataObjectPascal');
  return {
    formatVersion: 2,
    key,
    persistence: 'physical',
    titleField: 'name',
    fields: {
      name: { type: 'short_text', required: true },
      assignee: { type: 'relation', storage: 'relation' },
    },
    relations: {
      assignee: {
        kind: 'many_to_one',
        sourceField: 'assignee',
        target: 'User',
      },
    },
    access: { ownerField: 'assignee' },
    indexes: [],
  };
}

const defaultLayoutFields = ['name', 'assignee'] as const;

export function defaultEntityLayouts(key: string): LayoutDocument[] {
  const structured = (kind: Exclude<LayoutKind, 'kanban'>): LayoutDocument => ({
    formatVersion: 2,
    entity: key,
    kind,
    blocks: [
      {
        key: 'main',
        rows: [
          {
            key: 'mainRow',
            columns: [
              {
                key: 'mainColumn',
                fields: kind === 'list' ? [...defaultLayoutFields] : ['assignee'],
              },
            ],
          },
        ],
      },
    ],
  });
  return [
    structured('create'),
    structured('detail'),
    structured('compact'),
    structured('list'),
    {
      formatVersion: 2,
      entity: key,
      kind: 'kanban',
      fields: [...defaultLayoutFields],
    },
  ];
}

/**
 * Upgrade only missing defaults. Existing entity fields, relations, access
 * mappings and layout documents are user-owned and always win byte-for-byte.
 */
export function ensureConfigurationDefaults(bundle: ConfigurationBundle): ConfigurationBundle {
  const copy = cloneJson(bundle);
  for (const entity of copy.entities) {
    if (entity.persistence !== 'physical' || entity.archived) continue;

    const assignee = entity.fields['assignee'];
    const relation = entity.relations?.['assignee'];
    if (!assignee && !relation) {
      entity.fields['assignee'] = { type: 'relation', storage: 'relation' };
      entity.relations = {
        ...entity.relations,
        assignee: {
          kind: 'many_to_one',
          sourceField: 'assignee',
          target: 'User',
        },
      };
      if (!entity.access?.ownerField) entity.access = { ...entity.access, ownerField: 'assignee' };
    }

    const existingKinds = new Set(
      copy.layouts.filter((layout) => layout.entity === entity.key).map((layout) => layout.kind),
    );
    copy.layouts.push(
      ...defaultEntityLayouts(entity.key).filter((layout) => !existingKinds.has(layout.kind)),
    );

    for (const [localeKey, locale] of Object.entries(copy.translations)) {
      const translation = locale.entities[entity.key];
      if (translation && !Object.hasOwn(translation.fields, 'assignee'))
        translation.fields['assignee'] = authoredFieldLabel(copy, localeKey, 'metadataAssignee');
    }
  }
  return copy;
}

export function createEntity(
  bundle: ConfigurationBundle,
  input: NewEntityInput,
): ConfigurationBundle {
  if (!input.singular.trim() || !input.plural.trim() || !input.titleFieldLabel.trim())
    throw new LocalizedError('metadataLabelsRequired');
  const previous = bundle.entities.find((item) => item.key === input.key);
  if (previous && !previous.deleted) throw new LocalizedError('metadataObjectKeyOccupied');
  const entity = previous ? cloneJson(previous) : newEntity(input.key);
  delete entity.deleted;
  delete entity.archived;
  entity.ui = { icon: input.icon, color: input.color };
  const locale = input.locale.split('-')[0] || input.locale;
  const copy = copyEntityTranslation(setEntity(bundle, entity), locale, input.key);
  if (!previous) copy.layouts = [...copy.layouts, ...defaultEntityLayouts(input.key)];
  const translations = (copy.translations[locale] ??= {
    common: {},
    entities: {},
  });
  translations.entities[input.key] = {
    singular: input.singular.trim(),
    plural: input.plural.trim(),
    fields: {
      name: input.titleFieldLabel.trim(),
      assignee: authoredFieldLabel(copy, locale, 'metadataAssignee'),
    },
  };
  return copy;
}

export function setEntity(bundle: ConfigurationBundle, entity: EntitySource): ConfigurationBundle {
  const copy = { ...bundle, entities: [...bundle.entities] };
  const index = copy.entities.findIndex((item) => item.key === entity.key);
  const previous = copy.entities[index]?.titleField;
  if (previous && previous !== entity.titleField)
    copy.layouts = copy.layouts.map((layout) =>
      layout.entity === entity.key ? cardTitleLayout(layout, entity.titleField, previous) : layout,
    );
  if (index < 0) copy.entities.push(cloneJson(entity));
  else copy.entities[index] = cloneJson(entity);
  return copy;
}

export function addRelation(
  bundle: ConfigurationBundle,
  objectKey: string,
  key: string,
  relation: RelationSource,
): ConfigurationBundle {
  const original = bundle.entities.find((entity) => entity.key === objectKey)?.relations?.[key];
  validateRelationEndpoints(
    bundle,
    objectKey,
    key,
    relation,
    original?.deleted ? { ownerKey: objectKey, key } : undefined,
  );
  const inverses = inverseRelationEndpoints(relation);
  const copy = copyEntities(bundle, objectKey, ...inverses.map((endpoint) => endpoint.objectKey));
  const source = copy.entities.find((item) => item.key === objectKey);
  if (!source || (source.relations?.[key] && !source.relations[key]?.deleted))
    throw new LocalizedError('metadataRelationKeyNew');
  const sourceType = ['one_to_many', 'many_to_many', 'polymorphic_to_many'].includes(relation.kind)
    ? 'relation_many'
    : 'relation';
  addEndpoint(source, relation.sourceField, sourceType, Boolean(relation.archived));
  for (const endpoint of inverses) {
    const target = copy.entities.find((item) => item.key === endpoint.objectKey);
    if (!target || !canAddInverseRelationField(target, relation.kind))
      throw new LocalizedError('metadataInverseFieldDenied');
    addEndpoint(
      target,
      endpoint.field,
      relationMany(relation.kind, true) ? 'relation_many' : 'relation',
      Boolean(relation.archived),
    );
  }
  source.relations = { ...source.relations, [key]: cloneJson(relation) };
  return copy;
}

/** Existing identities stay fixed; missing inverse descriptions and fields are additive. */
export function updateRelation(
  bundle: ConfigurationBundle,
  objectKey: string,
  key: string,
  update: Pick<
    RelationSource,
    'targetKey' | 'targetField' | 'allowedTargets' | 'targetEndpoints' | 'inverseGeneration'
  >,
): ConfigurationBundle {
  const original = bundle.entities.find((entity) => entity.key === objectKey)?.relations?.[key];
  if (!original) throw new LocalizedError('metadataRelationNotFound');
  const relation = { ...cloneJson(original), ...update };
  if (original.targetField && relation.targetField !== original.targetField)
    throw new LocalizedError('metadataInverseFieldImmutable');
  if (original.targetKey && relation.targetKey !== original.targetKey)
    throw new LocalizedError('metadataInverseKeyImmutable');
  for (const [target, endpoint] of Object.entries(original.targetEndpoints ?? {})) {
    const next = relation.targetEndpoints?.[target];
    if (
      !relation.allowedTargets?.includes(target) ||
      next?.key !== endpoint.key ||
      next.field !== endpoint.field
    )
      throw new LocalizedError('metadataInverseImmutable');
  }
  validateRelationEndpoints(bundle, objectKey, key, relation, { ownerKey: objectKey, key });
  const inverses = inverseRelationEndpoints(relation);
  const existing = inverseRelationEndpoints(original);
  const copy = copyEntities(bundle, objectKey, ...inverses.map((endpoint) => endpoint.objectKey));
  for (const endpoint of inverses) {
    if (
      existing.some(
        (item) => item.objectKey === endpoint.objectKey && item.field === endpoint.field,
      )
    )
      continue;
    const target = copy.entities.find((entity) => entity.key === endpoint.objectKey);
    if (!target || !canAddInverseRelationField(target, relation.kind))
      throw new LocalizedError('metadataInverseFieldDenied');
    addEndpoint(
      target,
      endpoint.field,
      relationMany(relation.kind, true) ? 'relation_many' : 'relation',
      Boolean(relation.archived),
    );
  }
  const owner = copy.entities.find((entity) => entity.key === objectKey)!;
  owner.relations![key] = relation;
  return copy;
}

export function setRelationArchived(
  bundle: ConfigurationBundle,
  objectKey: string,
  relationKey: string,
  archived: boolean,
): ConfigurationBundle {
  const original = bundle.entities.find((item) => item.key === objectKey)?.relations?.[relationKey];
  const inverses = original ? inverseRelationEndpoints(original) : [];
  const copy = copyEntities(bundle, objectKey, ...inverses.map((endpoint) => endpoint.objectKey));
  const source = copy.entities.find((item) => item.key === objectKey);
  const relation = source?.relations?.[relationKey];
  if (!source || !relation) throw new LocalizedError('metadataRelationNotFound');

  const sourceField = source.fields[relation.sourceField];
  if (!sourceField || !['relation', 'relation_many'].includes(sourceField.type))
    throw new LocalizedError('metadataRelationSourceMissing');
  if (
    archived &&
    (source.access?.ownerField === relation.sourceField ||
      source.access?.groupField === relation.sourceField)
  )
    throw new LocalizedError('metadataClearAssignment');

  relation.archived = archived;
  sourceField.archived = archived;

  for (const endpoint of inverses) {
    const target = copy.entities.find((item) => item.key === endpoint.objectKey);
    const targetField = target?.fields[endpoint.field];
    if (!target || !targetField || !['relation', 'relation_many'].includes(targetField.type))
      throw new LocalizedError('metadataRelationInverseMissing');
    if (
      archived &&
      (target.access?.ownerField === endpoint.field || target.access?.groupField === endpoint.field)
    )
      throw new LocalizedError('metadataClearInverseAssignment');
    targetField.archived = archived;
  }

  return copy;
}

function addEndpoint(entity: EntitySource, key: string, type: string, archived = false): void {
  if (!/^[a-z][A-Za-z0-9]{0,62}$/.test(key)) throw new LocalizedError('metadataEndpointKeyInvalid');
  const field = entity.fields[key];
  if (field && field.type !== type) throw new LocalizedError('metadataExistingFieldType');
  if (field?.deleted) entity.fields[key] = { ...field, archived: false, deleted: false };
  entity.fields[key] ??= { type, storage: 'relation' };
  if (archived) entity.fields[key]!.archived = true;
}

export type ImageMode = 'none' | 'avatar' | 'cover';
export function setEntityImage(
  bundle: ConfigurationBundle,
  entityKey: string,
  mode: ImageMode,
): ConfigurationBundle {
  let next = copyEntities(bundle, entityKey);
  const entity = next.entities.find((item) => item.key === entityKey);
  if (!entity || entity.persistence === 'system') throw new LocalizedError('metadataPhysicalImage');
  const existing = entity.fields['recordImage'];
  if (existing && existing.type !== 'image') throw new LocalizedError('metadataImageKeyOccupied');
  if (!existing && mode === 'none') return next;
  entity.fields['recordImage'] = {
    ...existing,
    type: 'image',
    storage: 'column',
    archived: mode === 'none',
    config: { mode },
    presentation: { layoutEditor: false, copyable: false },
  };
  for (const key of Object.keys(next.translations)) {
    next = copyEntityTranslation(next, key, entityKey);
    const translation = next.translations[key]!;
    const labels = (translation.entities[entityKey] ??= { fields: {} });
    labels.fields['recordImage'] ??= authoredFieldLabel(next, key, 'fieldType_image');
  }
  return next;
}
