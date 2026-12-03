import { sameConfiguration } from './configuration-snapshot';
import type { ConfigurationBundle } from './contracts';

function changedItems<T>(
  items: readonly T[] | undefined,
  previous: readonly T[] | undefined,
): readonly T[] {
  return items === previous ? [] : (items ?? []);
}

function resources(bundle: ConfigurationBundle, other: ConfigurationBundle) {
  const files = new Map<string, unknown>();
  for (const { fields, indexes, relations, ...definition } of changedItems(
    bundle.entities,
    other.entities,
  )) {
    const root = `objects/${definition.key}`;
    files.set(`${root}/definition.json`, definition);
    files.set(`${root}/fields.json`, fields);
    if (indexes !== undefined) files.set(`${root}/indexes.json`, indexes);
    if (relations !== undefined) files.set(`${root}/relations.json`, relations);
  }
  for (const layout of changedItems(bundle.layouts, other.layouts))
    files.set(`objects/${layout.entity}/layouts/${layout.kind}.json`, layout);
  if (bundle.navigation !== other.navigation && bundle.navigation !== null)
    files.set('navigation/main.json', bundle.navigation);
  for (const [locale, labels] of Object.entries(
    bundle.translations === other.translations ? {} : bundle.translations,
  )) {
    files.set(`i18n/${locale}/common.json`, labels.common);
    for (const [owner, entries] of Object.entries(labels.entities))
      files.set(`objects/${owner}/i18n/${locale}.json`, entries);
  }
  for (const item of changedItems(bundle.catalogs, other.catalogs))
    files.set(`catalogs/${item.key}.json`, item);
  for (const owner of changedItems(bundle.pipelines, other.pipelines))
    files.set(`pipelines/${owner.objectKey}.json`, owner);
  if (bundle.formatVersion === 4) {
    if (other.formatVersion !== 4 || other.preferences !== bundle.preferences)
      files.set('settings/preferences.json', bundle.preferences);
    for (const draft of changedItems(
      bundle.workflows,
      other.formatVersion === 4 ? other.workflows : undefined,
    ))
      files.set(`workflows/${draft.id}.json`, draft);
    for (const action of changedItems(
      bundle.workflowActions,
      other.formatVersion === 4 ? other.workflowActions : undefined,
    ))
      files.set(`workflow-actions/${action.id}.json`, action);
  }
  return files;
}

export function changedResources(before: ConfigurationBundle, after: ConfigurationBundle) {
  const baseline = resources(before, after);
  const desired = resources(after, before);
  const changes: Record<string, unknown> = {};
  for (const [name, value] of desired)
    if (!sameConfiguration(baseline.get(name), value)) changes[name] = value;
  for (const name of baseline.keys()) if (!desired.has(name)) changes[name] = null;
  return changes;
}
