<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, ref, shallowRef, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { useRoute, useRouter } from 'vue-router';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import type { DropdownMenuItem } from '@nuxt/ui';
import USelect from '@nuxt/ui/components/Select.vue';
import { requireInjection } from '@core/runtime/injection';
import {
  contextConfigurationDialogPort,
  navigationAuthoringPort,
  resourcesPort,
  type ContextConfigurationRequest,
} from '@core/runtime/ports';
import { namedRoute, routeNames } from '@core/routing/routes';
import { useLabels } from '@core/i18n/use-labels';
import { useSession } from '@core/auth/use-session';
import { invalidateConfiguration } from '@core/query/invalidation';
import { buildMenu, safeNavigationTarget, type MenuItem } from './navigation';
import {
  appendMenuObject,
  removeMenuEntry,
  type NavigationAuthoringEntry,
  type NavigationAuthoringKind,
} from './navigation-authoring';
import { useNavigationPointerDrag } from './use-navigation-pointer-drag';
import { useLayoutEditorMode } from './use-layout-editor-mode';
import { defaultMenuEntries } from './sidebar-default-menu';
import SidebarMenuActions from './SidebarMenuActions.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import AppearancePicker from '@core/ui/AppearancePicker.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { usePreferences } from '@core/preferences/use-preferences';
const uiText = useUiText();

const emit = defineEmits<{ navigate: [] }>();
const api = requireInjection(resourcesPort);
const authoring = requireInjection(navigationAuthoringPort);
const cache = useQueryClient();
const labels = useLabels();
const session = useSession();
const preferences = usePreferences();
const route = useRoute();
const router = useRouter();
const home = namedRoute(routeNames.dashboard);
const homeActive = computed(() => route.name === routeNames.dashboard);
const navigation = useQuery({
  queryKey: ['navigation'],
  queryFn: ({ signal }) => api.navigation(signal),
});
const layoutMode = useLayoutEditorMode();
const editing = computed(
  () => layoutMode.value && session.administrativeAccess('settings', 'write'),
);
const dialog = shallowRef(inject(contextConfigurationDialogPort, undefined));
const request = ref<ContextConfigurationRequest>();
const sourceKey = ['configuration', 'sidebar-navigation'];
const source = useQuery({
  queryKey: sourceKey,
  queryFn: ({ signal }) => authoring.load(signal),
  enabled: editing,
  staleTime: 0,
  refetchOnWindowFocus: false,
});
const sourceError = source.error;
const navigationError = navigation.error;

function retrySource() {
  void source.refetch();
}

function retryNavigation() {
  void navigation.refetch();
}

const defaults = computed(() => defaultMenuEntries(navigation.data.value?.entries ?? []));
const currentSource = computed(
  () => (editing.value ? authoring.preview?.value : undefined) ?? source.data.value,
);
const entries = computed(() => currentSource.value?.entries ?? defaults.value);
const ready = computed(() => editing.value && source.isSuccess.value && navigation.isSuccess.value);
const adding = ref(false);
const addKind = ref<NavigationAuthoringKind>('object');
const addObjectKey = ref('');
const addLabel = ref('');
const addTarget = ref('');
const addParentId = ref<string>();
const editId = ref<string>();
const addIcon = ref('folder');
const addColor = ref('#71717a');
const expanded = ref(new Set<string>());
const collapsed = ref(new Set<string>());
const saving = ref(false);
const saveError = ref<unknown>();
let retrySave: (() => void) | undefined;
const groups = computed(() => {
  if (navigation.error.value) return [];
  if (!ready.value)
    return buildMenu(navigation.data.value?.entries ?? [], navigation.data.value?.configured);
  const published = new Map(
    navigation.data.value?.entries.map((entry) => [entry.objectKey, entry]),
  );
  return buildMenu(
    entries.value.map((entry) => ({
      icon: entry.objectKey ? published.get(entry.objectKey)?.icon : undefined,
      color: entry.objectKey ? published.get(entry.objectKey)?.color : undefined,
      ...entry,
    })),
    true,
  );
});

watch(editing, (enabled) => {
  if (!enabled) {
    adding.value = false;
    request.value = undefined;
    endDrag();
  }
});

function active(item: MenuItem): boolean {
  if (item.objectKey && String(route.params['objectKey'] ?? '') === item.objectKey) return true;
  return item.to ? router.resolve(item.to).path === route.path : false;
}

function folderOpen(group: { id: string; items: MenuItem[] }): boolean {
  const saved = preferences.values.value.sidebarFolders?.[group.id];
  if (saved !== undefined) return saved;
  if (collapsed.value.has(group.id)) return false;
  return expanded.value.has(group.id) || group.items.some(active);
}

function toggleFolder(id: string) {
  const nextExpanded = new Set(expanded.value);
  const nextCollapsed = new Set(collapsed.value);
  const group = groups.value.find((item) => item.id === id);
  const nextOpen = !(group ? folderOpen(group) : false);
  if (!nextOpen) {
    nextExpanded.delete(id);
    nextCollapsed.add(id);
  } else {
    nextCollapsed.delete(id);
    nextExpanded.add(id);
  }
  expanded.value = nextExpanded;
  collapsed.value = nextCollapsed;
  preferences.writer.patch({
    sidebarFolders: {
      ...preferences.values.value.sidebarFolders,
      [id]: nextOpen,
    },
  });
}

async function persist(next: NavigationAuthoringEntry[] | null) {
  if (saving.value || !editing.value) return;
  saving.value = true;
  saveError.value = undefined;
  retrySave = undefined;
  try {
    await authoring.save(next);
    if (authoring.preview) return;
    cache.setQueryData(sourceKey, {
      entries: next,
      entityKeys: currentSource.value?.entityKeys ?? [],
    });
    await invalidateConfiguration(cache);
  } catch (error) {
    saveError.value = error;
    retrySave = () => void persist(next);
  } finally {
    saving.value = false;
  }
}

function remove(id: string) {
  void persist(removeMenuEntry(entries.value, id));
}

function start(kind: NavigationAuthoringKind, parentId?: string, entry?: NavigationAuthoringEntry) {
  editId.value = entry?.id;
  addParentId.value = parentId;
  addKind.value = kind;
  addObjectKey.value = entry?.objectKey ?? currentSource.value?.entityKeys[0] ?? '';
  addLabel.value = entry?.label ?? '';
  addTarget.value = entry?.target ?? '';
  addIcon.value = entry?.icon ?? 'folder';
  addColor.value = entry?.color ?? '#71717a';
  adding.value = true;
}

function submit() {
  const kind = addKind.value;
  const objectKey = addObjectKey.value;
  const label = kind === 'object' ? labels.entity(objectKey, true) : addLabel.value.trim();
  if (
    !label ||
    (kind === 'object' && !objectKey) ||
    (kind === 'link' && !safeNavigationTarget(addTarget.value.trim()))
  )
    return;
  if (kind === 'object') {
    try {
      const next = appendMenuObject(entries.value, objectKey, label, addParentId.value ?? null);
      adding.value = false;
      void persist(next);
    } catch (error) {
      adding.value = false;
      saveError.value = error;
      retrySave = () => void source.refetch();
    }
    return;
  }
  const entry: NavigationAuthoringEntry = {
    id: editId.value ?? crypto.randomUUID(),
    kind,
    label,
    parentId: addParentId.value ?? null,
    ...(kind === 'link' ? { target: addTarget.value.trim() } : {}),
    ...(kind === 'folder' ? { icon: addIcon.value, color: addColor.value } : {}),
  };
  const next = editId.value
    ? entries.value.map((item) => (item.id === editId.value ? entry : item))
    : [...entries.value, entry];
  adding.value = false;
  void persist(next);
}

function addActions(parent?: string): DropdownMenuItem[] {
  const actions: DropdownMenuItem[] = [
    {
      label: translateUi('shellAddExistingObject'),
      icon: 'i-tabler-list',
      onSelect: () => start('object', parent),
    },
  ];
  if (dialog.value)
    actions.push({
      label: translateUi('newObject'),
      icon: 'i-tabler-square-plus',
      onSelect: () => {
        request.value = {
          kind: 'object',
          objectKey: '',
          create: true,
          navigation: { entries: entries.value, parentId: parent ?? null },
        };
      },
    });
  if (!parent)
    actions.push({
      label: translateUi('shellAddSection'),
      icon: 'i-tabler-section',
      onSelect: () => start('section'),
    });
  if (!parent)
    actions.push({
      label: translateUi('shellAddFolder'),
      icon: 'i-tabler-folder-plus',
      onSelect: () => start('folder', parent),
    });
  actions.push({
    label: translateUi('shellAddLink'),
    icon: 'i-tabler-link',
    onSelect: () => start('link', parent),
  });
  return actions;
}
function rowActions(id: string): DropdownMenuItem[] {
  const entry = entries.value.find((item) => item.id === id);
  if (!entry) return [];
  const actions = entry.kind === 'folder' ? addActions(id) : [];
  if (entry.objectKey && dialog.value) {
    const objectKey = entry.objectKey;
    actions.push({
      label: translateUi('relationMiniTableDefault'),
      icon: 'i-tabler-settings',
      onSelect: () => {
        request.value = { kind: 'object', objectKey };
      },
    });
  }
  if (entry.kind !== 'object')
    actions.push({
      label: translateUi('change'),
      icon: 'i-tabler-pencil',
      onSelect: () => start(entry.kind, entry.parentId ?? undefined, entry),
    });
  actions.push({
    label: translateUi('shellRemoveFromMenu'),
    icon: 'i-tabler-trash',
    color: 'error',
    onSelect: () => remove(id),
  });
  return actions;
}

const canDrag = computed(() => ready.value && !saving.value);
const rowsById = computed(() => new Map(entries.value.map((entry) => [entry.id, entry])));
const { targetId, rootTarget, position, endDrag, bindPointer } = useNavigationPointerDrag(
  () => entries.value,
  () => canDrag.value,
  (id, target) => {
    const next = entries.value.filter((entry) => entry.id !== id);
    const index = target.before
      ? next.findIndex((entry) => entry.id === target.before)
      : next.length;
    const latest = rowsById.value.get(id);
    if (index < 0 || !latest) return;
    next.splice(index, 0, { ...latest, parentId: target.parentId || null });
    void persist(next);
  },
);
</script>

<template>
  <nav
    class="sidebar-navigation"
    :aria-label="uiText('shellMainNavigation')"
    :data-navigation-editing="canDrag || undefined"
  >
    <UButton
      :to="home"
      color="neutral"
      variant="ghost"
      class="min-w-0 w-full justify-start gap-2 px-2 text-[13px]"
      :class="
        homeActive
          ? 'sidebar-navigation__item--active'
          : 'text-[var(--muted-strong)] hover:bg-[var(--surface-hover)] hover:text-foreground'
      "
      @click="emit('navigate')"
    >
      <AppIcon name="home" :size="18" />
      <span>{{ labels.t('home') }}</span>
    </UButton>
    <UButton
      :to="{ name: routeNames.calendar }"
      color="neutral"
      variant="ghost"
      class="min-w-0 w-full justify-start gap-2 px-2 text-[13px]"
      :class="
        route.name === routeNames.calendar
          ? 'sidebar-navigation__item--active'
          : 'text-[var(--muted-strong)]'
      "
      @click="emit('navigate')"
    >
      <AppIcon name="calendar" :size="18" /><span>{{ uiText('calendar') }}</span>
    </UButton>

    <div data-navigation-groups>
      <div
        v-for="group in groups"
        :data-navigation-group="group.id"
        :key="group.id"
        :class="group.kind === 'implicit' && !group.label ? 'space-y-px' : 'mt-2.5'"
        role="group"
        :aria-label="group.label || undefined"
      >
        <div
          v-if="group.label"
          class="sidebar-navigation__row"
          :class="{
            'sidebar-navigation__item--active': targetId === group.id && position === 'inside',
          }"
          :data-navigation-row="group.id"
          :data-drop-position="targetId === group.id ? position : undefined"
          :ref="(element) => bindPointer(group.id, element)"
          @dragstart.prevent
        >
          <button
            v-if="group.kind === 'folder'"
            type="button"
            class="sidebar-navigation__folder min-w-0 flex-1"
            :aria-expanded="folderOpen(group)"
            @click="toggleFolder(group.id)"
          >
            <span
              class="sidebar-navigation__folder-icon"
              :style="group.color ? { color: group.color } : undefined"
            >
              <AppIcon :name="group.icon ?? 'folder'" :size="17" />
            </span>
            <span class="min-w-0 grow truncate text-left">{{ group.label }}</span>
            <AppIcon name="chevron-right" :size="14" class="sidebar-navigation__folder-chevron" />
          </button>
          <div
            v-else-if="group.label"
            role="separator"
            :aria-label="group.label"
            class="sidebar-navigation__group-label min-w-0 flex-1"
          >
            {{ group.label }}
          </div>
          <SidebarMenuActions
            v-if="ready"
            :items="rowActions(group.id)"
            :label="uiText('shellActionsValue1', group.label)"
            :disabled="saving"
          />
        </div>
        <div
          :class="{ 'sidebar-navigation__children': group.kind === 'folder' }"
          v-show="group.kind !== 'folder' || folderOpen(group)"
          data-navigation-children
          class="space-y-px"
        >
          <p
            v-if="!group.items.length && group.kind === 'folder'"
            :data-navigation-empty="group.id"
            class="sidebar-navigation__empty"
          >
            {{ uiText('shellFolderIsEmpty') }}
          </p>
          <div
            v-for="item in group.items"
            :key="item.id"
            class="sidebar-navigation__row"
            :class="{ 'sidebar-navigation__item--active': active(item) }"
            :data-navigation-row="item.id"
            :data-drop-position="targetId === item.id ? position : undefined"
            :ref="(element) => bindPointer(item.id, element)"
            @dragstart="canDrag && $event.preventDefault()"
          >
            <UButton
              :draggable="canDrag ? false : undefined"
              :to="item.to"
              :href="item.href"
              :target="item.href ? '_blank' : undefined"
              :rel="item.href ? 'noopener noreferrer' : undefined"
              color="neutral"
              variant="ghost"
              class="min-w-0 w-full justify-start gap-2 px-2 text-[13px]"
              @click="emit('navigate')"
            >
              <span
                class="grid size-[18px] shrink-0 place-items-center"
                :style="item.color ? { color: item.color } : undefined"
                ><AppIcon :name="item.icon" :size="17" :stroke="2.25"
              /></span>
              <span class="min-w-0 truncate text-left">{{
                item.objectKey && item.label === item.objectKey
                  ? labels.entity(item.objectKey, true)
                  : item.label
              }}</span>
            </UButton>
            <SidebarMenuActions
              v-if="ready"
              :items="rowActions(item.id)"
              :label="uiText('shellActionsValue1', item.label)"
              :disabled="saving"
            />
          </div>
        </div>
      </div>
    </div>
    <div
      v-if="ready"
      class="rounded-md"
      :class="{ 'sidebar-navigation__item--active': rootTarget }"
      data-navigation-root-drop
    >
      <SidebarMenuActions
        root
        :label="uiText('shellAddToMenu')"
        :disabled="saving"
        :items="[
          ...addActions(),
          {
            label: uiText('shellRestoreDefaultMenu'),
            icon: 'i-tabler-restore',
            onSelect: () => persist(null),
          },
        ]"
      />
    </div>
    <UModal
      v-model:open="adding"
      :title="editId ? uiText('shellEditMenuItem') : uiText('shellAddToMenu')"
    >
      <template #body>
        <form class="grid gap-3" @submit.prevent="submit">
          <USelect
            v-if="addKind === 'object'"
            v-model="addObjectKey"
            :items="
              (currentSource?.entityKeys ?? []).map((key) => ({
                label: labels.entity(key, true),
                value: key,
              }))
            "
            :aria-label="uiText('object')"
          />
          <UInput
            v-else
            v-model="addLabel"
            required
            :placeholder="uiText('label')"
            :aria-label="uiText('shellItemName')"
          />
          <AppearancePicker
            v-if="addKind === 'folder'"
            v-model:icon="addIcon"
            v-model:color="addColor"
          />
          <UInput
            v-if="addKind === 'link'"
            v-model="addTarget"
            required
            placeholder="https://"
            :aria-label="uiText('target')"
          />
          <UButton
            type="submit"
            class="justify-self-end"
            :disabled="saving || (addKind === 'link' && !safeNavigationTarget(addTarget.trim()))"
            >{{ editId ? uiText('save') : uiText('add') }}</UButton
          >
        </form>
      </template>
    </UModal>
    <component :is="dialog" v-if="editing && dialog && request" v-model:request="request" />
    <ErrorState v-if="editing && saveError" :error="saveError" @retry="retrySave?.()" />
    <ErrorState v-if="editing && sourceError" :error="sourceError" @retry="retrySource" />
    <ErrorState v-if="navigationError" :error="navigationError" @retry="retryNavigation" />
  </nav>
</template>

<style scoped>
[data-navigation-editing] [data-navigation-row] {
  cursor: grab;
  user-select: none;
  touch-action: none;
}
</style>
