type EntityLabels = {
  singular: string;
  plural: string;
  fields: Record<string, string>;
};

const resources = import.meta.glob<Record<string, string> | EntityLabels>(
  ['@resources/i18n/{en,ru}/**/*.json'],
  { eager: true, import: 'default' },
);

function dictionary(locale: string) {
  const common: Record<string, string> = {};
  const entities: Record<string, EntityLabels> = {};
  for (const [path, resource] of Object.entries(resources)) {
    const relative = path.split(`/i18n/${locale}/`)[1];
    if (!relative) continue;
    if (relative.startsWith('objects/')) {
      entities[relative.slice('objects/'.length, -'.json'.length)] = resource as EntityLabels;
      continue;
    }
    for (const [key, text] of Object.entries(resource)) {
      if (Object.hasOwn(common, key) || typeof text !== 'string') {
        throw new Error(`Invalid factory translation ${path}: ${key}`);
      }
      common[key] = text;
    }
  }
  if (!Object.keys(common).length || !Object.keys(entities).length) {
    throw new Error(`Missing factory translations for ${locale}`);
  }
  return { common, entities };
}

export const factoryLabels = { en: dictionary('en'), ru: dictionary('ru') };

// Use the English factory paths, the same catalogue that routes overrides on the server.
export const factoryLabelAreas = Object.fromEntries(
  Object.entries(resources).flatMap(([path, resource]) => {
    const area = path.split('/i18n/en/')[1];
    return area && !area.startsWith('objects/') ? [[area, Object.keys(resource)]] : [];
  }),
) as Readonly<Record<string, readonly string[]>>;
