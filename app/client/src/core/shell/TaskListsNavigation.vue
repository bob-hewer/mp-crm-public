<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, ref } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import SidebarMenuActions from './SidebarMenuActions.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import AppearancePicker from '@core/ui/AppearancePicker.vue';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import { useRecordValidation } from '@core/forms/record-validation';
import { useNotifications } from '@core/ui/use-notifications';
import { createCommandKey } from '@core/http/idempotency-key';
import { invalidateRecords } from '@core/query/invalidation';
import { requireInjection } from '@core/runtime/injection';
import { useSession } from '@core/auth/use-session';
import { recordsPort, sessionPort, taskListTypeSettingsPort } from '@core/runtime/ports';
import {
  taskFolderObjectKey,
  taskListObjectKey,
  taskListRoute,
  tasksRoute,
} from '@core/routing/routes';
import {
  taskListFolder,
  taskListPosition,
  taskListSettingsAction,
  useTaskLists,
} from '@core/records/use-task-lists';
import { useRecordActions } from '@core/records/use-record-actions';
import { recordTitle } from '@core/records/record-title';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { useSidebarRowDrag } from './use-sidebar-row-drag';
import { useTaskFolderState } from './use-task-folder-state';
import { useTaskDrag } from './ui-state';
const uiText = useUiText();

const TaskListTypeSettings = inject(taskListTypeSettingsPort, undefined);
const typeSettings = ref<string>();
const session = inject(sessionPort, undefined) ? useSession() : undefined;
const emit = defineEmits<{ navigate: [] }>();
const api = requireInjection(recordsPort);
const cache = useQueryClient();
const notices = useNotifications();
const router = useRouter();
const route = useRoute();
const scope = useTaskLists();
const actions = useRecordActions();
const taskDrag = useTaskDrag();
const folders = useTaskFolderState('list');
const dialog = ref<{ key: string; record?: RecordEnvelope }>();
const deleting = ref<RecordEnvelope>();
const name = ref('');
const icon = ref('');
const color = ref('#64748b');
const privateList = ref(false);
const subtaskDepth = ref(4);
const bookingEnabled = ref(false);
const folder = ref('');
const creating = ref(false);
const moving = ref(false);
const step = 1024;
let attempt: { fingerprint: string; key: string } | undefined;
const isFolder = (record: RecordEnvelope) => record.objectKey === taskFolderObjectKey;
const model = (key: string) =>
  (key === taskFolderObjectKey ? scope.folders : scope.lists).descriptor.value;
const title = (record: RecordEnvelope) => recordTitle(record, 'name');
const listIcon = (record: RecordEnvelope) =>
  typeof record.values['icon'] === 'string' ? record.values['icon'] : undefined;
const writable = (record: RecordEnvelope) => model(record.objectKey)?.actions['update'];
const compare = (a: RecordEnvelope, b: RecordEnvelope) =>
  taskListPosition(a) - taskListPosition(b) || a.id.localeCompare(b.id);
const folderIds = computed(() => new Set(scope.folders.items.value.map((record) => record.id)));
const parent = (record: RecordEnvelope) => {
  const id = taskListFolder(record);
  return id && folderIds.value.has(id) ? id : '';
};
const root = computed(() =>
  [
    ...scope.folders.items.value,
    ...scope.lists.items.value.filter((record) => !parent(record)),
  ].sort(compare),
);
const children = (id: string) =>
  scope.lists.items.value.filter((record) => parent(record) === id).sort(compare);
const rows = computed(() =>
  root.value.flatMap((record) => [
    { record, nested: false },
    ...(isFolder(record) && folders.isOpen(record.id, true)
      ? children(record.id).map((child) => ({ record: child, nested: true }))
      : []),
  ]),
);
const folderOptions = computed(() => [
  { label: translateUi('shellNoFolder'), value: 'root' },
  ...scope.folders.items.value.map((record) => ({ label: title(record), value: record.id })),
]);
const busy = computed(() => creating.value || moving.value || actions.busy.value);
const validation = useRecordValidation(() => dialog.value?.key ?? taskListObjectKey);
const dialogIsFolder = computed(() => dialog.value?.key === taskFolderObjectKey);
const dialogTitle = computed(() =>
  dialog.value?.record
    ? dialogIsFolder.value
      ? translateUi('shellEditFolder')
      : translateUi('shellEditList')
    : dialogIsFolder.value
      ? translateUi('shellCreateFolder')
      : translateUi('shellCreateList'),
);

function edit(key: string, record?: RecordEnvelope) {
  validation.clear();
  attempt = undefined;
  name.value = record ? title(record) : '';
  icon.value = (record && listIcon(record)) || '';
  color.value = typeof record?.values['color'] === 'string' ? record.values['color'] : '#64748b';
  privateList.value = record?.values['isPrivate'] === true;
  subtaskDepth.value = Number(record?.values.subtaskDepth ?? 4);
  bookingEnabled.value = record?.values.bookingEnabled === true;
  folder.value = (record && parent(record)) || 'root';
  dialog.value = { key, record };
}

async function save() {
  const change = dialog.value;
  if (!change || busy.value || !name.value.trim()) return;
  validation.clear();
  const descriptor = model(change.key);
  if (!descriptor) return;
  const destination = folder.value === 'root' ? '' : folder.value;
  const siblings = destination ? children(destination) : root.value;
  const originalFolder = change.record && parent(change.record);
  const values: RecordValues = { name: name.value.trim() };
  if (!dialogIsFolder.value) {
    if (icon.value) values['icon'] = icon.value;
    values['color'] = color.value;
    values['isPrivate'] = privateList.value;
    if (model(change.key)?.fields.some((f) => f.key === 'subtaskDepth' && f.api.write))
      values.subtaskDepth = Number(subtaskDepth.value);
    values.bookingEnabled = bookingEnabled.value;
    if (!change.record || originalFolder !== destination) values['folder'] = destination || null;
  }
  if (!change.record || (!dialogIsFolder.value && originalFolder !== destination))
    values['position'] = (siblings.length ? taskListPosition(siblings.at(-1)!) : 0) + step;
  try {
    if (change.record) {
      const fields = descriptor.valuesSchemas.patch.properties;
      const patch = Object.fromEntries(
        Object.entries(values).filter(
          ([key, value]) =>
            Object.hasOwn(fields, key) &&
            (key === 'folder' || change.record?.values[key] !== value),
        ),
      );
      if (
        !Object.keys(patch).length ||
        (await actions.update(
          change.record,
          patch,
          descriptor.modelRevision,
          true,
          undefined,
          undefined,
          { errorMode: 'throw' },
        ))
      )
        dialog.value = undefined;
      return;
    }
    const initial = Object.fromEntries(
      Object.entries(values).filter(([key]) =>
        Object.hasOwn(descriptor.valuesSchemas.create.properties, key),
      ),
    );
    const fingerprint = JSON.stringify([change.key, descriptor.modelRevision, initial]);
    if (attempt?.fingerprint !== fingerprint) attempt = { fingerprint, key: createCommandKey() };
    creating.value = true;
    const result = await api.create(change.key, descriptor.modelRevision, initial, attempt.key);
    await invalidateRecords(cache, { [change.key]: [result.id] });
    dialog.value = undefined;
    if (destination) folders.setOpen(destination, true);
  } catch (error) {
    if (!validation.report(error)) notices.error(error);
  } finally {
    creating.value = false;
  }
}

async function remove() {
  const record = deleting.value;
  const descriptor = record && model(record.objectKey);
  if (!record || !descriptor) return;
  await actions.remove(record, descriptor.modelRevision, () => {
    deleting.value = undefined;
    if (route.params['listId'] === record.id) void router.replace(tasksRoute());
  });
}

const { targetId, startDrag } = useSidebarRowDrag(taskDrag, {
  rows: () => rows.value.map(({ record }) => record),
  writable: (record: RecordEnvelope) => !busy.value && Boolean(writable(record)),
  isGroup: isFolder,
  parent,
  commit: (source, target) => void move(source, target),
});

async function move(source: RecordEnvelope, target: { parentId: string; before?: string }) {
  if (busy.value || !writable(source)) return;
  moving.value = true;
  try {
    await persistMove(source, target);
  } finally {
    moving.value = false;
  }
}

async function persistMove(source: RecordEnvelope, target: { parentId: string; before?: string }) {
  const descriptor = model(source.objectKey);
  if (!descriptor) return;
  const siblings = (target.parentId ? children(target.parentId) : root.value).filter(
    (item) => item.id !== source.id,
  );
  const index = target.before
    ? siblings.findIndex((item) => item.id === target.before)
    : siblings.length;
  if (index < 0) return;
  const before = siblings[index];
  const after = siblings[index - 1];
  const lower = after ? taskListPosition(after) : undefined;
  const upper = before ? taskListPosition(before) : undefined;
  let position =
    lower === undefined
      ? (upper ?? step) - step
      : upper === undefined
        ? lower + step
        : Math.floor((lower + upper) / 2);
  if (lower !== undefined && upper !== undefined && position <= lower) {
    // Older or imported rows can have identical ranks. Spread the neighboring
    // rows out using their ordinary record versions before inserting the row.
    for (const [rank, sibling] of siblings.entries()) {
      const siblingModel = model(sibling.objectKey);
      const next = (rank + 1) * step;
      if (taskListPosition(sibling) === next) continue;
      if (
        !siblingModel ||
        !(await actions.update(sibling, { position: next }, siblingModel.modelRevision, false))
      )
        return;
    }
    position = index * step + step / 2;
  }
  await actions.update(
    source,
    {
      position,
      ...(!isFolder(source) && parent(source) !== target.parentId
        ? { folder: target.parentId || null }
        : {}),
    },
    descriptor.modelRevision,
    false,
  );
  if (target.parentId) folders.setOpen(target.parentId, true);
}
const createItems = computed(() => [
  ...(scope.lists.descriptor.value?.actions['create']
    ? [
        {
          label: translateUi('shellCreateList'),
          icon: 'i-tabler-list',
          onSelect: () => edit(taskListObjectKey),
        },
      ]
    : []),
  ...(scope.folders.descriptor.value?.actions['create']
    ? [
        {
          label: translateUi('shellCreateFolder'),
          icon: 'i-tabler-folder',
          onSelect: () => edit(taskFolderObjectKey),
        },
      ]
    : []),
]);
function rowItems(record: RecordEnvelope) {
  return [
    ...(!isFolder(record) &&
    TaskListTypeSettings &&
    session?.administrativeAccess('settings', 'update')
      ? [
          taskListSettingsAction(() => {
            typeSettings.value = record.id;
          }),
        ]
      : []),
    ...(writable(record)
      ? [
          {
            label: translateUi('change'),
            icon: 'i-tabler-pencil',
            onSelect: () => edit(record.objectKey, record),
          },
        ]
      : []),
    ...(model(record.objectKey)?.actions['delete']
      ? [
          {
            label: translateUi('delete'),
            icon: 'i-tabler-trash',
            onSelect: () => {
              deleting.value = record;
            },
          },
        ]
      : []),
  ];
}
</script>

<template>
  <section
    v-if="scope.lists.descriptor.value || scope.folders.descriptor.value"
    data-task-list-nav
    class="mt-3 border-t border-border pt-2"
  >
    <div
      class="flex items-center justify-between gap-1 rounded-md pl-2 pr-1"
      :class="{ 'bg-[var(--brand-soft)]': targetId === 'root' }"
      data-task-list-root-drop
    >
      <h2 class="text-xs font-semibold text-muted">{{ uiText('shellLists') }}</h2>
      <SidebarMenuActions
        v-if="createItems.length"
        :items="createItems"
        create
        :label="uiText('shellCreateAListOrFolder')"
      />
    </div>
    <div
      v-for="{ record, nested } in rows"
      :key="record.id"
      class="group flex min-h-8 items-center gap-1 rounded-md pr-1 text-[13px] hover:bg-[var(--surface-hover)]"
      :class="{
        'pl-5': nested,
        'pl-2': !nested,
        'bg-[var(--brand-soft)]':
          route.params['listId'] === record.id ||
          targetId === record.id ||
          (taskDrag.target?.kind === 'list' && taskDrag.target.id === record.id),
      }"
      :data-task-drop="isFolder(record) ? undefined : record.id"
      data-task-drop-kind="list"
      :data-task-list-row="record.id"
      @pointerdown="startDrag($event, record)"
    >
      <button
        v-if="isFolder(record)"
        type="button"
        class="flex min-w-0 flex-1 items-center gap-2 text-left"
        :aria-expanded="folders.isOpen(record.id, true)"
        @click="folders.setOpen(record.id, !folders.isOpen(record.id, true))"
      >
        <AppIcon :name="folders.isOpen(record.id, true) ? 'folder-open' : 'folder'" :size="16" />
        <span class="truncate">{{ title(record) }}</span>
      </button>
      <RouterLink
        v-else
        class="flex min-w-0 flex-1 items-center gap-2 py-1"
        draggable="false"
        :to="taskListRoute(record.id)"
        @click="emit('navigate')"
      >
        <AppIcon
          :name="listIcon(record) || (record.values['isPrivate'] ? 'lock' : 'list')"
          :size="16"
          :style="{ color: String(record.values['color'] ?? '') }"
        />
        <span class="truncate">{{ title(record) }}</span>
        <span
          v-if="record.values['isPrivate'] && listIcon(record)"
          :title="uiText('shellPrivateList')"
        >
          <AppIcon name="lock" :size="12" class="shrink-0 text-muted" />
        </span>
      </RouterLink>
      <SidebarMenuActions
        v-if="rowItems(record).length"
        :items="rowItems(record)"
        :label="uiText('shellActions') + title(record)"
      />
    </div>
  </section>

  <UModal
    :open="Boolean(dialog)"
    :title="dialogTitle"
    :dismissible="!busy"
    @update:open="!$event && (dialog = undefined)"
  >
    <template #body>
      <form class="grid gap-3" @submit.prevent="save">
        <UInput
          v-model="name"
          v-bind="validation.control('name')"
          :placeholder="uiText('label')"
          :aria-label="uiText('label')"
          required
          autofocus
          :disabled="busy"
        />
        <template v-if="!dialogIsFolder">
          <AppearancePicker
            :icon="icon || (privateList ? 'lock' : 'list')"
            v-model:color="color"
            :aria-invalid="Boolean(validation.issues.color || validation.issues.icon) || undefined"
            :class="{
              'ring ring-inset ring-error': validation.issues.color || validation.issues.icon,
            }"
            :disabled="busy"
            @update:icon="icon = $event"
          />
          <USelect
            v-model="folder"
            v-bind="validation.control('folder')"
            :items="folderOptions"
            :aria-label="uiText('folder')"
            :disabled="busy"
          />
          <UFormField
            v-if="
              dialog &&
              model(dialog.key)?.fields.some((f) => f.key === 'subtaskDepth' && f.api.write)
            "
            :label="uiText('shellSubtaskLevels')"
          >
            <NumericInput
              :model-value="String(subtaskDepth)"
              :invalid="Boolean(validation.issues.subtaskDepth)"
              min="1"
              max="32"
              step="1"
              required
              @update:model-value="subtaskDepth = Number($event)"
            />
          </UFormField>
          <UCheckbox
            v-if="
              dialog &&
              model(dialog.key)?.fields.some((f) => f.key === 'bookingEnabled' && f.api.write)
            "
            v-model="bookingEnabled"
            v-bind="validation.control('bookingEnabled')"
            :label="uiText('shellShowThisListWhenBookingManually')"
          />
          <UCheckbox
            :model-value="privateList"
            v-bind="validation.control('isPrivate')"
            :label="uiText('shellPrivateList')"
            :disabled="busy"
            @update:model-value="privateList = $event === true"
          />
        </template>
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="ghost" :disabled="busy" @click="dialog = undefined">{{
            uiText('cancel')
          }}</UButton>
          <UButton type="submit" :loading="busy" :disabled="!name.trim()">{{
            uiText('save')
          }}</UButton>
        </div>
      </form>
    </template>
  </UModal>
  <TaskListTypeSettings
    v-if="typeSettings"
    :list-id="typeSettings"
    @close="typeSettings = undefined"
  />
  <ConfirmDialog
    :open="Boolean(deleting)"
    :title="
      deleting && isFolder(deleting) ? uiText('shellDeleteFolder') : uiText('shellDeleteList')
    "
    :description="
      deleting?.values['isPrivate'] ? uiText('shellMoveTheTasksFirstOrExplicitlyRemove') : undefined
    "
    :busy="busy"
    destructive
    :confirm-label="uiText('delete')"
    @update:open="!$event && (deleting = undefined)"
    @confirm="remove"
  />
</template>
