<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { LocalizedError } from '@core/i18n/localized-error';
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { z } from 'zod';
import UBadge from '@nuxt/ui/components/Badge.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import EmptyState from '@core/ui/EmptyState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { entitySettingsRoute } from '@core/routing/routes';
import { useLabels } from '@core/i18n/use-labels';
import { cloneJson, type ConfigurationBundle } from '../application/contracts';
import { catalogItemSchema, catalogSchema, type CatalogSource } from '../application/catalogs';
import EnumOptionsEditor from '@core/fields/EnumOptionsEditor.vue';
const uiText = useUiText();

const props = defineProps<{ bundle: ConfigurationBundle; catalogId?: string }>();
const emit = defineEmits<{ change: [bundle: ConfigurationBundle] }>();
const labels = useLabels();
const query = ref('');
const archived = ref(false);
const opened = ref(false);
const draft = ref<CatalogSource>();
const error = shallowRef<unknown>();
const isNew = ref(false);
const itemsValid = ref(true);
let openedQueryId: string | undefined;
const catalogs = computed(() => props.bundle.catalogs ?? []);
const visible = computed(() => {
  const search = query.value.trim().toLocaleLowerCase(labels.locale.value);
  return [...catalogs.value]
    .filter((catalog) => catalog.active !== archived.value)
    .filter(
      (catalog) =>
        !search ||
        `${catalog.label} ${catalog.key}`.toLocaleLowerCase(labels.locale.value).includes(search),
    )
    .sort((a, b) => a.label.localeCompare(b.label, labels.locale.value));
});
function usages(catalog: CatalogSource) {
  return props.bundle.entities.flatMap((entity) =>
    Object.entries(entity.fields).flatMap(([key, field]) => {
      const source = field.config?.['optionSource'];
      return source &&
        typeof source === 'object' &&
        'catalogId' in source &&
        source.catalogId === catalog.id
        ? [`${entity.key}.${key}`]
        : [];
    }),
  );
}
function edit(catalog: CatalogSource) {
  draft.value = cloneJson(catalog);
  isNew.value = false;
  itemsValid.value = true;
  error.value = undefined;
  opened.value = true;
}
function create() {
  draft.value = {
    id: crypto.randomUUID(),
    key: `catalog_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
    label: '',
    active: true,
    items: [],
  };
  isNew.value = true;
  itemsValid.value = true;
  error.value = undefined;
  opened.value = true;
}
function changeItems(config: Record<string, unknown>) {
  if (!draft.value || draft.value.owner || !Array.isArray(config['options'])) return;
  const parsed = z
    .array(catalogItemSchema.partial({ id: true, order: true, active: true }))
    .safeParse(config['options']);
  itemsValid.value = parsed.success;
  if (parsed.success)
    draft.value.items = parsed.data.map((item, order) => ({
      ...item,
      id:
        item.id ??
        draft.value?.items.find((previous) => previous.key === item.key)?.id ??
        crypto.randomUUID(),
      order,
      active: item.active ?? true,
    }));
  else error.value = new LocalizedError('settingsCheckTheOptionNamesAndKeys');
}
function save() {
  if (!draft.value || draft.value.owner || !itemsValid.value) return;
  const parsed = catalogSchema.safeParse(draft.value);
  if (!parsed.success) {
    error.value = new LocalizedError('settingsEnterANameAndCheckTheCatalog');
    return;
  }
  const catalog = parsed.data;
  if (catalogs.value.some((other) => other.id !== catalog.id && other.key === catalog.key)) {
    error.value = new LocalizedError('settingsACatalogWithThisKeyAlreadyExists');
    return;
  }
  if (new Set(catalog.items.map((item) => item.key)).size !== catalog.items.length) {
    error.value = new LocalizedError('settingsOptionKeysMustBeUnique');
    return;
  }
  const next = { ...props.bundle };
  const updated = isNew.value
    ? [...catalogs.value, catalog]
    : catalogs.value.map((item) => (item.id === catalog.id ? catalog : item));
  emit(
    'change',
    next.formatVersion === 1
      ? { ...next, formatVersion: 2, catalogs: updated }
      : { ...next, catalogs: updated },
  );
  opened.value = false;
}
watch(
  () => [props.catalogId, catalogs.value] as const,
  ([id]) => {
    if (!id) {
      openedQueryId = undefined;
      return;
    }
    if (opened.value || id === openedQueryId) return;
    const found = catalogs.value.find((item) => item.id === id);
    if (found) {
      openedQueryId = id;
      edit(found);
    }
  },
  { immediate: true },
);
</script>
<template>
  <div>
    <div class="mb-4 flex flex-wrap items-center gap-2">
      <LocalSearch
        v-model="query"
        :placeholder="uiText('settingsSearchCatalogs')"
        :aria-label="uiText('settingsSearchCatalogsHelp')"
      />
      <div class="flex gap-1">
        <UButton color="neutral" :variant="archived ? 'ghost' : 'soft'" @click="archived = false">{{
          uiText('settingsActive')
        }}</UButton>
        <UButton color="neutral" :variant="archived ? 'soft' : 'ghost'" @click="archived = true">{{
          uiText('archiveTab')
        }}</UButton>
      </div>
      <UButton icon="i-tabler-plus" class="sm:ml-auto" @click="create">{{
        uiText('settingsNewCatalog')
      }}</UButton>
    </div>
    <div v-if="visible.length" class="data-surface table-scroll">
      <table :aria-label="uiText('catalogs')">
        <thead>
          <tr>
            <th scope="col">{{ uiText('label') }}</th>
            <th scope="col">{{ uiText('key') }}</th>
            <th scope="col">{{ uiText('fieldsOptions') }}</th>
            <th scope="col">{{ uiText('fields') }}</th>
            <th scope="col">{{ uiText('settingsManagement') }}</th>
            <th scope="col">
              <span class="sr-only">{{ uiText('actions') }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="catalog in visible" :key="catalog.id">
            <td>
              <UButton
                color="neutral"
                variant="link"
                class="p-0 font-medium"
                @click="edit(catalog)"
                >{{ catalog.label }}</UButton
              >
            </td>
            <td>
              <code class="text-xs text-muted">{{ catalog.key }}</code>
            </td>
            <td>
              {{ catalog.items.filter((item) => item.active).length }} / {{ catalog.items.length }}
            </td>
            <td :title="usages(catalog).join(', ')">{{ usages(catalog).length }}</td>
            <td>
              <UBadge v-if="catalog.owner" color="neutral" variant="subtle"
                >{{ uiText('settingsPipelines') }}
                {{ labels.entity(catalog.owner.objectKey) }}</UBadge
              ><span v-else class="text-muted">{{ uiText('settingsManually') }}</span>
            </td>
            <td class="table-action">
              <UButton
                color="neutral"
                variant="ghost"
                icon="i-tabler-pencil"
                :aria-label="uiText('settingsOpenValue1', catalog.label)"
                @click="edit(catalog)"
              />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <EmptyState
      v-else
      :message="
        query
          ? uiText('noSearchResults')
          : archived
            ? uiText('settingsNoArchivedCatalogs')
            : uiText('settingsNoCatalogsYet')
      "
    />
    <UModal
      v-model:open="opened"
      :title="isNew ? uiText('settingsNewCatalog') : draft?.label || uiText('settingsCatalog')"
      :ui="{ content: 'sm:max-w-5xl' }"
    >
      <template #body>
        <form v-if="draft" id="catalog-form" class="grid gap-5" @submit.prevent="save">
          <div v-if="draft.owner" class="rounded-lg border border-default bg-elevated p-3 text-sm">
            {{ uiText('settingsOptionsAreManagedByThePipelinesOf')
            }}{{ labels.entity(draft.owner.objectKey) }}».
            <RouterLink :to="entitySettingsRoute(draft.owner.objectKey)" class="field-link ml-1">{{
              uiText('relationMiniTableDefault')
            }}</RouterLink>
          </div>
          <div class="grid gap-4 settings-field-grid">
            <UFormField :label="uiText('label')">
              <UInput
                v-model="draft.label"
                :aria-label="uiText('settingsCatalogName')"
                :disabled="Boolean(draft.owner)"
                required
                maxlength="120"
              />
            </UFormField>
            <UFormField :label="uiText('key')">
              <UInput
                v-model="draft.key"
                :aria-label="uiText('settingsCatalogKey')"
                :disabled="!isNew"
                pattern="[a-z][a-z0-9_]{0,62}"
                required
              />
            </UFormField>
          </div>
          <UCheckbox
            v-model="draft.active"
            :label="uiText('settingsAvailableForNewSelections')"
            :disabled="Boolean(draft.owner)"
          />
          <p class="text-sm text-muted">
            {{ uiText('settingsInactiveOptionsRemainInExistingRecordsAnd') }}
          </p>
          <EnumOptionsEditor
            mode="catalog"
            :published-keys="
              catalogs.find((catalog) => catalog.id === draft?.id)?.items.map((item) => item.key) ??
              []
            "
            :config="{ options: draft.items }"
            :show-custom-options="false"
            :read-only="Boolean(draft.owner)"
            :stable-keys="true"
            @change="changeItems"
          />
          <ErrorState v-if="error" :error="error" />
        </form>
      </template>
      <template #footer>
        <div class="ml-auto flex gap-2">
          <UButton color="neutral" variant="outline" @click="opened = false">{{
            draft?.owner ? uiText('close') : uiText('cancel')
          }}</UButton>
          <UButton v-if="!draft?.owner" type="submit" form="catalog-form">{{
            uiText('save')
          }}</UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
