import { translateUi } from '@core/i18n/ui-text';
import { defineAsyncComponent, type Component } from 'vue';
import type { IconifyIcon } from '@iconify/vue/offline';
import { icons as eagerIcons } from 'virtual:mp-crm-icons/eager';
import { curatedIcons } from './curated-icons';
import { legacyIconKey, legacyPickerId, normalizeIconId } from './icon-id';
import { localIconComponent } from './local-icon';

export { normalizeIconId } from './icon-id';

export interface IconEntry {
  id: string;
  label: string;
  aliases: string;
}

interface IconSource {
  name: string;
  load?: () => Promise<{ icons: Readonly<Record<string, IconifyIcon>> }>;
}

const curated = new Map<string, (typeof curatedIcons)[keyof typeof curatedIcons]>(
  Object.entries(curatedIcons),
);
const components = new Map<string, Component>(
  Object.entries(eagerIcons).map(([name, data]) => [name, localIconComponent(name, data)]),
);
const fallback = components.get('layout-grid')!;
let iconIndexPromise: Promise<Map<string, IconSource>> | undefined;
let cataloguePromise: Promise<readonly IconEntry[]> | undefined;

function loadIconIndex() {
  iconIndexPromise ??= import('virtual:mp-crm-icons/catalogue').then(({ partitions }) => {
    const index = new Map<string, IconSource>();
    for (const name of Object.keys(eagerIcons)) index.set(name, { name });
    for (const partition of partitions) {
      for (const name of partition.names) index.set(name, { name, load: partition.load });
    }
    return index;
  });
  return iconIndexPromise;
}

let legacyIndex: Map<string, IconSource> | undefined;
function findIcon(index: Map<string, IconSource>, id: string): IconSource | undefined {
  const exact = index.get(id);
  if (exact) return exact;
  if (!legacyIndex) {
    legacyIndex = new Map();
    for (const icon of index.values()) {
      legacyIndex.set(legacyPickerId(icon.name), icon);
      legacyIndex.set(legacyIconKey(icon.name), icon);
    }
  }
  return legacyIndex.get(id) ?? legacyIndex.get(legacyIconKey(id));
}

export function resolveIconComponent(value: string | undefined): Component {
  const id = normalizeIconId(value);
  const name = curated.get(id)?.icon ?? id;
  const cached = components.get(name);
  if (cached) return cached;

  const component = defineAsyncComponent({
    async loader() {
      const index = await loadIconIndex();
      const source = findIcon(index, name);
      if (!source) return fallback;
      if (!source.load) return components.get(source.name) ?? fallback;
      const data = (await source.load()).icons[source.name];
      return data ? localIconComponent(source.name, data) : fallback;
    },
    errorComponent: fallback,
  });
  components.set(name, component);
  return component;
}

export function loadIconCatalogue(): Promise<readonly IconEntry[]> {
  cataloguePromise ??= loadIconIndex().then((index) => {
    const entries = new Map<string, IconEntry>();
    for (const [id, value] of curated) {
      entries.set(id, {
        id,
        get label() {
          return translateUi(value.labelKey);
        },
        aliases: value.aliases,
      });
    }
    for (const name of index.keys()) {
      if (name.endsWith('-filled')) continue;
      const id = legacyPickerId(name);
      if (!entries.has(id)) entries.set(id, { id, label: id, aliases: '' });
    }
    return [...entries.values()].sort((left, right) => left.id.localeCompare(right.id));
  });
  return cataloguePromise;
}
