import { z } from 'zod';
import { ApiError } from '@core/http/errors';
import {
  bundleSchema,
  cloneJson,
  type ConfigurationBundle,
} from '@platform/configuration/application/contracts';

const publication = z.object({
  expectedRevision: z.string(),
  changes: z.record(z.string(), z.unknown()),
});

/** Apply only the scoped resource documents exercised by the browser fixtures. */
export function applyFixtureResources(
  current: { revision: string; bundle: ConfigurationBundle },
  body: unknown,
): ConfigurationBundle {
  const request = publication.parse(body);
  if (request.expectedRevision !== current.revision)
    throw new ApiError(409, 'CONFIGURATION_CONFLICT', 'Fixture revision changed');

  const bundle = cloneJson(current.bundle);
  const entities = new Map<string, Record<string, unknown>>(
    bundle.entities.map((entity) => [entity.key, { ...entity }]),
  );
  for (const [path, value] of Object.entries(request.changes)) {
    const [, owner, section] =
      /^objects\/([^/]+)\/(definition|fields|indexes|relations)\.json$/.exec(path) ?? [];
    if (owner && section) {
      const entity = entities.get(owner) ?? {};
      if (section === 'definition') {
        const { fields, indexes, relations } = entity;
        entities.set(owner, {
          ...z.record(z.string(), z.unknown()).parse(value),
          fields,
          indexes,
          relations,
        });
      } else {
        if (value === null) delete entity[section];
        else entity[section] = value;
        entities.set(owner, entity);
      }
      continue;
    }
    const layout = /^objects\/([^/]+)\/layouts\/([^/]+)\.json$/.exec(path);
    if (layout) {
      bundle.layouts = bundle.layouts.filter(
        (item) => item.entity !== layout[1] || item.kind !== layout[2],
      );
      if (value !== null) {
        const parsed = z
          .object({
            entity: z.literal(layout[1]!),
            kind: z.literal(layout[2]!),
            legacyLayouts: z.array(z.record(z.string(), z.unknown())).optional(),
          })
          .passthrough()
          .parse(value);
        if (
          [parsed, ...(parsed.legacyLayouts ?? [])].some(
            (item) => 'revision' in item || 'policyRevision' in item,
          )
        )
          throw new Error('Projected layout revision cannot be published');
        // Validate the full layout, including nested legacy layouts, below.
        const validated = bundleSchema.parse({ ...bundle, layouts: [value] }).layouts[0]!;
        bundle.layouts.push(validated);
      }
      continue;
    }
    const labels = /^objects\/([^/]+)\/i18n\/([^/]+)\.json$/.exec(path);
    const common = /^i18n\/([^/]+)\/common\.json$/.exec(path);
    if (labels || common) {
      const locale = labels?.[2] ?? common![1]!;
      const translations = bundle.translations[locale] ?? { common: {}, entities: {} };
      if (labels) {
        if (value === null) delete translations.entities[labels[1]!];
        else Object.assign(translations.entities, { [labels[1]!]: value });
      } else Object.assign(translations, { common: value ?? {} });
      bundle.translations[locale] = translations;
      continue;
    }
    if (path === 'navigation/main.json') Object.assign(bundle, { navigation: value });
    else throw new Error(`Unsupported fixture resource: ${path}`);
  }
  return bundleSchema.parse({ ...bundle, entities: [...entities.values()] });
}
