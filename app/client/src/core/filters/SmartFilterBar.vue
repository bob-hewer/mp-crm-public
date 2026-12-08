<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import { Temporal } from 'temporal-polyfill';
import { useLabels } from '@core/i18n/use-labels';
import { usePreferences } from '@core/preferences/use-preferences';
import { useRecordPreferences } from '@core/preferences/use-record-preferences';
import { useMinuteSignal } from '@core/ui/use-minute-signal';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { overdueTaskFilters } from '@core/records/task-sections';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { Filter } from '@core/records/contracts';
import { resourcesPort, recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import ErrorState from '@core/ui/ErrorState.vue';
import type { FilterPreset, PresetWrite } from '@core/resources/resources-api';
import { sameValue } from '@core/records/value-equality';
import FilterBuilder from './FilterBuilder.vue';
import {
  togglePreset,
  selectionFilters,
  type ActivePreset,
  type FilterSelection,
} from './filter-selection';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  modelValue: Filter[];
  dynamicFilter?: ActivePreset;
  chipsTarget?: HTMLElement | null;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: Filter[]] }>();
const api = requireInjection(resourcesPort);
const records = requireInjection(recordsPort);
const notify = useNotifications();
const modal = ref(false);
const busy = ref(false);
const cache = useQueryClient();
function selectionKey(value: Filter[]) {
  return [
    'filter-selection',
    props.metadata.key,
    props.metadata.policyRevision,
    props.metadata.modelRevision,
    value,
  ];
}
function previous(value: Filter[]): FilterSelection {
  return cache.getQueryData<FilterSelection>(selectionKey(value)) ?? { manual: value, active: [] };
}
const selection = ref<FilterSelection>(previous(props.modelValue));
const catalog = useQuery({
  queryKey: computed(() => [
    'filter-presets',
    props.metadata.key,
    props.metadata.policyRevision,
    props.metadata.modelRevision,
  ]),

  queryFn: ({ signal }) => api.presets(props.metadata.key, signal),
});
const items = computed(() => (catalog.error.value ? [] : (catalog.data.value?.items ?? [])));
const labels = useLabels();
const preferences = usePreferences();
const recordPreferences = useRecordPreferences(() => props.metadata.key);
const overdueId = 'task-overdue';
const hasOverdue = computed(
  () =>
    props.metadata.key === 'Task' &&
    [
      ['completed', 'eq'],
      ['dueAt', 'lt'],
      ['dueAt', 'is_null'],
      ['scheduledEndAt', 'lt'],
    ].every(([key, op]) =>
      props.metadata.fields.some(
        (field) => field.key === key && field.filterOperators.some((operator) => operator === op),
      ),
    ),
);
const clock = useMinuteSignal(hasOverdue);
const overdue = computed<ActivePreset | undefined>(() => {
  if (!hasOverdue.value) return undefined;
  const now = Temporal.Instant.fromEpochMilliseconds(clock.value).toZonedDateTimeISO(
    effectiveZone(labels.timeZone.value),
  );
  return {
    id: overdueId,
    name: labels.t('taskFilterOverdue'),
    filters: overdueTaskFilters(now, preferences.values.value.taskDayStart),
  };
});
const favoriteOverdue = computed(() => recordPreferences.values.value.favoriteOverdue === true);
const tags = computed(() => [
  ...(overdue.value &&
  favoriteOverdue.value &&
  !selection.value.active.some((item) => item.id === overdueId)
    ? [overdue.value]
    : []),
  ...items.value.filter((p) => p.favorite && !selection.value.active.some((a) => a.id === p.id)),
  ...selection.value.active,
]);
function update(next: FilterSelection) {
  cache.setQueryData(selectionKey(selectionFilters(next)), next);
  selection.value = next;
  emit('update:modelValue', selectionFilters(next));
}
function toggle(preset: ActivePreset) {
  update(
    togglePreset(
      selection.value,
      preset,
      items.value.find((i) => i.id === preset.id)?.incremental ?? true,
    ),
  );
}
watch(
  () => props.modelValue,
  (value) => {
    if (!sameValue(value, selectionFilters(selection.value))) selection.value = previous(value);
  },
);
watch(
  () => props.metadata.key,
  () => {
    selection.value = { manual: props.modelValue, active: [] };
    modal.value = false;
  },
);
watch(
  [() => catalog.data.value, overdue, selection],
  ([data]) => {
    const visible = new Map(data?.items.map((p) => [p.id, p]));
    const active = selection.value.active.flatMap((p) => {
      if (p.id === overdueId) return overdue.value ? [overdue.value] : [];
      if (!data || p.id === props.dynamicFilter?.id) return [p];
      const item = visible.get(p.id);
      return item ? [{ id: item.id, name: item.name, filters: item.filters }] : [];
    });
    if (!sameValue(active, selection.value.active)) update({ ...selection.value, active });
  },
  { immediate: true },
);
watch(
  () => props.dynamicFilter,
  (value) => {
    if (value && !selection.value.active.some((item) => item.id === value.id))
      update(togglePreset(selection.value, value, true));
  },
  { immediate: true },
);
const editor = ref<PresetWrite & { id: string }>();
const share = ref<FilterPreset>();
const recipient = ref<{ id: string; label: string }>();
const search = ref('');
const offset = ref(0);
watch(search, () => {
  offset.value = 0;
});
const users = useQuery({
  queryKey: computed(() => ['records', 'User', 'share-preset', search.value, offset.value]),
  enabled: computed(() => !!share.value),
  queryFn: ({ signal }) => records.searchLabels('User', search.value, offset.value, signal),
});
function edit(item?: FilterPreset) {
  editor.value = {
    id: item?.id ?? crypto.randomUUID(),
    name: item?.name ?? '',
    shared: item?.shared ?? false,
    incremental: item?.incremental ?? true,
    expectedVersion: item?.version ?? 0,
    filters: item?.filters ?? props.modelValue,
  };
  share.value = undefined;
}
function sharing(preset: FilterPreset) {
  share.value = preset;
  editor.value = undefined;
  recipient.value = undefined;
  search.value = '';
  offset.value = 0;
}
async function run(work: () => Promise<unknown>) {
  if (busy.value) return;
  busy.value = true;
  try {
    await work();
    await catalog.refetch();
  } catch (error) {
    notify.error(error);
  } finally {
    busy.value = false;
  }
}
function save() {
  const draft = editor.value;
  if (!draft) return;
  const { id, ...body } = draft;
  void run(async () => {
    await api.savePreset(props.metadata.key, id, body);
    editor.value = undefined;
    if (selection.value.active.some((item) => item.id === id))
      update({
        ...selection.value,
        active: selection.value.active.map((p) =>
          p.id === id ? { id, name: draft.name, filters: draft.filters } : p,
        ),
      });
  });
}
function remove(item: FilterPreset) {
  void run(async () => {
    await api.removePreset(props.metadata.key, item.id, item.version);
    if (selection.value.active.some((a) => a.id === item.id)) toggle(item);
  });
}
function copy(item: FilterPreset, userId?: string) {
  void run(async () => {
    await api.copyPreset(props.metadata.key, item.id, userId);
    share.value = undefined;
    notify.success();
  });
}
watch(modal, (value) => {
  if (!value) {
    editor.value = undefined;
    share.value = undefined;
  }
});
</script>
<template>
  <UButton size="sm" color="neutral" variant="outline" icon="i-tabler-filter" @click="modal = true">
    {{ labels.t('filters') }}<span v-if="modelValue.length"> · {{ modelValue.length }}</span>
  </UButton>
  <Teleport :to="chipsTarget || 'body'" :disabled="!chipsTarget">
    <div
      v-if="tags.length"
      class="flex flex-wrap items-center gap-1 py-1"
      :aria-label="uiText('filtersSmartFilters')"
    >
      <UButton
        v-for="tag in tags"
        :key="tag.id"
        size="xs"
        :variant="selection.active.some((p) => p.id === tag.id) ? 'solid' : 'outline'"
        :aria-pressed="selection.active.some((p) => p.id === tag.id)"
        @click="toggle(tag)"
        >{{ tag.name }}</UButton
      >
    </div>
  </Teleport>
  <UModal v-model:open="modal" :title="labels.t('filters')" :ui="{ content: 'sm:max-w-3xl' }">
    <template #body
      ><div class="grid gap-3">
        <ErrorState
          v-if="catalog.error.value"
          :error="catalog.error.value"
          @retry="catalog.refetch()"
        />
        <template v-if="editor">
          <UFormField :label="uiText('label')">
            <UInput v-model="editor.name" maxlength="120" />
          </UFormField>
          <UCheckbox :label="uiText('filtersIncremental')" v-model="editor.incremental" />
          <UCheckbox
            v-if="catalog.data.value?.canManageShared"
            :label="uiText('filtersSharedFilter')"
            v-model="editor.shared"
          />
          <FilterBuilder
            embedded
            :label="uiText('filtersFilterConditions')"
            :metadata="metadata"
            v-model="editor.filters"
          />
          <div class="flex justify-end gap-2">
            <UButton variant="ghost" color="neutral" @click="editor = undefined">{{
              uiText('cancel')
            }}</UButton
            ><UButton :disabled="!editor.name.trim() || busy" @click="save">{{
              uiText('save')
            }}</UButton>
          </div>
        </template>
        <template v-else-if="share">
          <UFormField
            :label="`${uiText('filtersRecipientOfAnIndependentCopyOf')}${share.name}»`"
            size="md"
          >
            <USelectMenu
              v-model="recipient"
              v-model:search-term="search"
              :ignore-filter="true"
              :items="users.data.value?.items ?? []"
              label-key="label"
              class="w-full"
              :placeholder="uiText('filtersSelectAUser')"
            />
          </UFormField>
          <ErrorState
            v-if="users.error.value"
            :error="users.error.value"
            @retry="users.refetch()"
          />
          <div class="flex gap-1">
            <UButton v-if="offset" variant="link" @click="offset -= 20">{{
              uiText('back')
            }}</UButton
            ><UButton
              v-if="offset + 20 < (users.data.value?.total ?? 0)"
              variant="link"
              @click="offset += 20"
              >{{ uiText('filtersMoreUsers') }}</UButton
            >
          </div>
          <div class="flex justify-end gap-2">
            <UButton variant="ghost" color="neutral" @click="share = undefined">{{
              uiText('cancel')
            }}</UButton
            ><UButton
              :disabled="!recipient || busy"
              @click="recipient && copy(share, recipient.id)"
              >{{ uiText('filtersSendCopy') }}</UButton
            >
          </div>
        </template>
        <template v-else>
          <FilterBuilder
            embedded
            size="sm"
            :label="uiText('filtersFilterConditions')"
            :metadata="metadata"
            :model-value="selection.manual"
            @update:model-value="
              update({ ...selection, manual: $event });
              modal = false;
            "
          />
          <h3 class="font-semibold">{{ uiText('filtersSmartFilters') }}</h3>
          <div v-if="overdue" class="flex items-center gap-1 border-b border-border pb-2">
            <UButton
              size="sm"
              color="neutral"
              :variant="selection.active.some((p) => p.id === overdueId) ? 'soft' : 'ghost'"
              @click="
                toggle(overdue);
                modal = false;
              "
              >{{ overdue.name }}</UButton
            >
            <span class="mr-auto text-xs text-muted">{{ uiText('filtersBuiltIn') }}</span>
            <UButton
              icon="i-tabler-star"
              size="xs"
              :variant="favoriteOverdue ? 'soft' : 'ghost'"
              :aria-label="
                favoriteOverdue
                  ? uiText('filtersRemoveFromFavorites')
                  : uiText('filtersAddToFavorites')
              "
              :aria-pressed="favoriteOverdue"
              :disabled="!recordPreferences.ready.value"
              @click="recordPreferences.patch({ favoriteOverdue: !favoriteOverdue })"
            />
          </div>
          <div
            v-for="item in items"
            :key="item.id"
            class="flex flex-wrap items-center gap-1 border-b border-border pb-2"
          >
            <UButton
              color="neutral"
              size="sm"
              :variant="selection.active.some((p) => p.id === item.id) ? 'soft' : 'ghost'"
              @click="
                toggle(item);
                modal = false;
              "
              >{{ item.name }}</UButton
            >
            <span class="mr-auto text-xs text-muted">{{
              item.shared ? uiText('filtersShared') : uiText('filtersPersonal')
            }}</span>
            <UButton
              icon="i-tabler-star"
              :aria-label="
                item.favorite
                  ? uiText('filtersRemoveFromFavorites')
                  : uiText('filtersAddToFavorites')
              "
              :aria-pressed="item.favorite"
              :variant="item.favorite ? 'soft' : 'ghost'"
              size="xs"
              :disabled="busy"
              @click="run(() => api.favoritePreset(metadata.key, item.id, !item.favorite))"
            />
            <UButton size="xs" variant="ghost" @click="sharing(item)">{{
              uiText('filtersShare')
            }}</UButton>
            <UButton size="xs" variant="ghost" :disabled="busy" @click="copy(item)">{{
              uiText('filtersPersonalCopy')
            }}</UButton>
            <UButton
              v-if="item.editable"
              :aria-label="uiText('filtersEditFilter')"
              icon="i-tabler-pencil"
              size="xs"
              variant="ghost"
              @click="edit(item)"
            />
            <UButton
              v-if="item.editable"
              :aria-label="uiText('filtersDeleteFilter')"
              icon="i-tabler-trash"
              color="error"
              size="xs"
              variant="ghost"
              :disabled="busy"
              @click="remove(item)"
            />
          </div>
          <UButton class="justify-self-start" icon="i-tabler-plus" @click="edit()">{{
            uiText('filtersCreateFilter')
          }}</UButton>
        </template>
      </div></template
    >
  </UModal>
</template>
