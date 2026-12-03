import { translateUi } from '@core/i18n/ui-text';
import { defineAsyncComponent, type Component } from 'vue';
import type { iconNames, loadIcon } from './icon-loaders.generated';
import IconBook from '@tabler/icons-vue/dist/esm/icons/IconBook.mjs';
import IconCalendar from '@tabler/icons-vue/dist/esm/icons/IconCalendar.mjs';
import IconChevronRight from '@tabler/icons-vue/dist/esm/icons/IconChevronRight.mjs';
import IconDatabase from '@tabler/icons-vue/dist/esm/icons/IconDatabase.mjs';
import IconExternalLink from '@tabler/icons-vue/dist/esm/icons/IconExternalLink.mjs';
import IconFolder from '@tabler/icons-vue/dist/esm/icons/IconFolder.mjs';
import IconHistory from '@tabler/icons-vue/dist/esm/icons/IconHistory.mjs';
import IconFlag from '@tabler/icons-vue/dist/esm/icons/IconFlag.mjs';
import IconHome from '@tabler/icons-vue/dist/esm/icons/IconHome.mjs';
import IconLayoutGrid from '@tabler/icons-vue/dist/esm/icons/IconLayoutGrid.mjs';
import IconList from '@tabler/icons-vue/dist/esm/icons/IconList.mjs';
import IconLogout from '@tabler/icons-vue/dist/esm/icons/IconLogout.mjs';
import IconMenu2 from '@tabler/icons-vue/dist/esm/icons/IconMenu2.mjs';
import IconPencil from '@tabler/icons-vue/dist/esm/icons/IconPencil.mjs';
import IconPlus from '@tabler/icons-vue/dist/esm/icons/IconPlus.mjs';
import IconRefresh from '@tabler/icons-vue/dist/esm/icons/IconRefresh.mjs';
import IconSearch from '@tabler/icons-vue/dist/esm/icons/IconSearch.mjs';
import IconSettings from '@tabler/icons-vue/dist/esm/icons/IconSettings.mjs';
import IconShield from '@tabler/icons-vue/dist/esm/icons/IconShield.mjs';
import IconUser from '@tabler/icons-vue/dist/esm/icons/IconUser.mjs';
import IconUsers from '@tabler/icons-vue/dist/esm/icons/IconUsers.mjs';
import IconX from '@tabler/icons-vue/dist/esm/icons/IconX.mjs';
import IconArchive from '@tabler/icons-vue/dist/esm/icons/IconArchive.mjs';
import IconShieldCheck from '@tabler/icons-vue/dist/esm/icons/IconShieldCheck.mjs';
import IconAdjustmentsHorizontal from '@tabler/icons-vue/dist/esm/icons/IconAdjustmentsHorizontal.mjs';
import IconInbox from '@tabler/icons-vue/dist/esm/icons/IconInbox.mjs';
import IconLoader2 from '@tabler/icons-vue/dist/esm/icons/IconLoader2.mjs';
import IconSelector from '@tabler/icons-vue/dist/esm/icons/IconSelector.mjs';
import IconCheck from '@tabler/icons-vue/dist/esm/icons/IconCheck.mjs';
import IconCopy from '@tabler/icons-vue/dist/esm/icons/IconCopy.mjs';
import IconGripVertical from '@tabler/icons-vue/dist/esm/icons/IconGripVertical.mjs';
import IconDotsVertical from '@tabler/icons-vue/dist/esm/icons/IconDotsVertical.mjs';
import IconArrowsDiagonal from '@tabler/icons-vue/dist/esm/icons/IconArrowsDiagonal.mjs';

export interface IconEntry {
  id: string;
  label: string;
  aliases: string;
}

const curated = new Map<string, { component: Component; label: string; aliases: string }>([
  [
    'dots-vertical',
    {
      component: IconDotsVertical,
      get label() {
        return translateUi('actions');
      },
      aliases: 'menu',
    },
  ],
  [
    'arrows-diagonal',
    {
      component: IconArrowsDiagonal,
      get label() {
        return translateUi('uiExpand');
      },
      aliases: 'expand',
    },
  ],
  [
    'object',
    {
      component: IconLayoutGrid,
      get label() {
        return translateUi('object');
      },
      aliases: 'grid сущность entity',
    },
  ],
  [
    'flag',
    {
      component: IconFlag,
      get label() {
        return translateUi('uiFlag');
      },
      aliases: 'deadline дедлайн',
    },
  ],
  [
    'home',
    {
      component: IconHome,
      get label() {
        return translateUi('home');
      },
      aliases: 'house обзор dashboard',
    },
  ],
  [
    'house',
    {
      component: IconHome,
      get label() {
        return translateUi('home');
      },
      aliases: 'home обзор dashboard',
    },
  ],
  [
    'settings',
    {
      component: IconSettings,
      get label() {
        return translateUi('settings');
      },
      aliases: 'preferences параметры',
    },
  ],
  [
    'shield',
    {
      component: IconShield,
      get label() {
        return translateUi('administration');
      },
      aliases: 'admin security права',
    },
  ],
  [
    'users',
    {
      component: IconUsers,
      get label() {
        return translateUi('users');
      },
      aliases: 'group команда люди',
    },
  ],
  [
    'group',
    {
      component: IconUsers,
      get label() {
        return translateUi('group');
      },
      aliases: 'users команда',
    },
  ],
  [
    'user',
    {
      component: IconUser,
      get label() {
        return translateUi('user');
      },
      aliases: 'person человек',
    },
  ],
  [
    'database',
    {
      component: IconDatabase,
      get label() {
        return translateUi('recordsData');
      },
      aliases: 'object storage база',
    },
  ],
  [
    'folder',
    {
      component: IconFolder,
      get label() {
        return translateUi('folder');
      },
      aliases: 'directory группа',
    },
  ],
  [
    'external-link',
    {
      component: IconExternalLink,
      get label() {
        return translateUi('uiExternalLink');
      },
      aliases: 'url link',
    },
  ],
  [
    'book-open',
    {
      component: IconBook,
      get label() {
        return translateUi('uiDocumentation');
      },
      aliases: 'book docs api',
    },
  ],
  [
    'history',
    {
      component: IconHistory,
      get label() {
        return translateUi('collaborationHistory');
      },
      aliases: 'audit журнал',
    },
  ],
  [
    'log-out',
    {
      component: IconLogout,
      get label() {
        return translateUi('logout');
      },
      aliases: 'logout signout',
    },
  ],
  [
    'logout',
    {
      component: IconLogout,
      get label() {
        return translateUi('logout');
      },
      aliases: 'log-out signout',
    },
  ],
  [
    'menu',
    {
      component: IconMenu2,
      get label() {
        return translateUi('uiMenu');
      },
      aliases: 'navigation hamburger',
    },
  ],
  [
    'chevron-right',
    {
      component: IconChevronRight,
      get label() {
        return translateUi('uiNext');
      },
      aliases: 'arrow next',
    },
  ],
  [
    'plus',
    {
      component: IconPlus,
      get label() {
        return translateUi('add');
      },
      aliases: 'create new',
    },
  ],
  [
    'refresh-cw',
    {
      component: IconRefresh,
      get label() {
        return translateUi('refresh');
      },
      aliases: 'reload sync',
    },
  ],
  [
    'pencil',
    {
      component: IconPencil,
      get label() {
        return translateUi('change');
      },
      aliases: 'edit',
    },
  ],
  [
    'list',
    {
      component: IconList,
      get label() {
        return translateUi('list');
      },
      aliases: 'table rows',
    },
  ],
  [
    'calendar-days',
    {
      component: IconCalendar,
      get label() {
        return translateUi('calendar');
      },
      aliases: 'date event',
    },
  ],
  [
    'calendar',
    {
      component: IconCalendar,
      get label() {
        return translateUi('calendar');
      },
      aliases: 'date event',
    },
  ],
  [
    'search',
    {
      component: IconSearch,
      get label() {
        return translateUi('search');
      },
      aliases: 'find filter',
    },
  ],
  [
    'x',
    {
      component: IconX,
      get label() {
        return translateUi('close');
      },
      aliases: 'close remove',
    },
  ],
  [
    'archive',
    {
      component: IconArchive,
      get label() {
        return translateUi('archiveTab');
      },
      aliases: '',
    },
  ],
  [
    'shield-check',
    {
      component: IconShieldCheck,
      get label() {
        return translateUi('metaAccess');
      },
      aliases: '',
    },
  ],
  [
    'adjustments-horizontal',
    {
      component: IconAdjustmentsHorizontal,
      get label() {
        return translateUi('uiConfigure');
      },
      aliases: '',
    },
  ],
  [
    'settings-2',
    {
      component: IconAdjustmentsHorizontal,
      get label() {
        return translateUi('uiConfigure');
      },
      aliases: '',
    },
  ],
  [
    'inbox',
    {
      component: IconInbox,
      get label() {
        return translateUi('recordsInbox');
      },
      aliases: '',
    },
  ],
  [
    'loader-circle',
    {
      component: IconLoader2,
      get label() {
        return translateUi('uiLoading');
      },
      aliases: '',
    },
  ],
  [
    'loader-2',
    {
      component: IconLoader2,
      get label() {
        return translateUi('uiLoading');
      },
      aliases: '',
    },
  ],
  [
    'selector',
    {
      component: IconSelector,
      get label() {
        return translateUi('choose');
      },
      aliases: '',
    },
  ],
  [
    'check',
    {
      component: IconCheck,
      get label() {
        return translateUi('completed');
      },
      aliases: '',
    },
  ],
  [
    'copy',
    {
      component: IconCopy,
      get label() {
        return translateUi('copy');
      },
      aliases: '',
    },
  ],
  [
    'grip-vertical',
    {
      component: IconGripVertical,
      get label() {
        return translateUi('move');
      },
      aliases: '',
    },
  ],
  [
    'menu-2',
    {
      component: IconMenu2,
      get label() {
        return translateUi('uiMenu');
      },
      aliases: '',
    },
  ],
  [
    'book',
    {
      component: IconBook,
      get label() {
        return translateUi('uiDocumentation');
      },
      aliases: '',
    },
  ],
  [
    'refresh',
    {
      component: IconRefresh,
      get label() {
        return translateUi('refresh');
      },
      aliases: '',
    },
  ],
  [
    'layout-grid',
    {
      component: IconLayoutGrid,
      get label() {
        return translateUi('object');
      },
      aliases: '',
    },
  ],
]);

const componentCache = new Map<string, Component>(
  [...curated].map(([id, value]) => [id, value.component]),
);
let cataloguePromise: Promise<readonly IconEntry[]> | undefined;
let modulePromise: Promise<{ iconNames: typeof iconNames; loadIcon: typeof loadIcon }> | undefined;

function loadOptionalIcons() {
  modulePromise ??= import('./icon-loaders.generated');
  return modulePromise;
}

function exportName(id: string): string {
  return `Icon${id
    .split('-')
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join('')}`;
}

function idFromExport(name: string): string | undefined {
  if (!/^Icon[A-Z0-9]/.test(name)) return undefined;
  const body = name.slice(4);
  if (!body || body.endsWith('Filled')) return undefined;
  return body
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
}

export function normalizeIconId(value: string | undefined): string {
  const normalized = value?.trim().replace(/^i-(?:lucide|tabler)-/, '') ?? '';
  return normalized || 'object';
}

export function resolveIconComponent(value: string | undefined): Component {
  const id = normalizeIconId(value);
  const cached = componentCache.get(id);
  if (cached) return cached;

  const component = defineAsyncComponent(async () => {
    const { loadIcon } = await loadOptionalIcons();
    return (await loadIcon(exportName(id))) ?? IconLayoutGrid;
  });
  componentCache.set(id, component);
  return component;
}

export function loadIconCatalogue(): Promise<readonly IconEntry[]> {
  cataloguePromise ??= loadOptionalIcons().then(({ iconNames }) => {
    const entries = new Map<string, IconEntry>();
    for (const [id, value] of curated)
      entries.set(id, { id, label: value.label, aliases: value.aliases });

    for (const name of iconNames) {
      const id = idFromExport(name);
      if (!id || entries.has(id)) continue;
      entries.set(id, { id, label: id, aliases: '' });
    }

    return [...entries.values()].sort((left, right) => left.id.localeCompare(right.id));
  });
  return cataloguePromise;
}
