<script setup lang="ts">
import { computed, ref } from 'vue';
import { RouterLink } from 'vue-router';
import UBadge from '@nuxt/ui/components/Badge.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UCard from '@nuxt/ui/components/Card.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import { entitySettingsRoute, namedRoute, routeNames } from '@core/routing/routes';
import { useLabels } from '@core/i18n/use-labels';
import AppIcon from '@core/ui/AppIcon.vue';
import EmptyState from '@core/ui/EmptyState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import MetadataLifecycleActions from './MetadataLifecycleActions.vue';
import ConfigurationTransferMenu from './ConfigurationTransferMenu.vue';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import { recordOpeningMode, recordOpeningLabels } from '@core/records/record-opening';

const labels = useLabels();
const draft = useConfigurationDraft();
const query = ref('');
const archivedTab = ref(false);
const createRoute = namedRoute(routeNames.entityCreate);
const settingsRoute = namedRoute(routeNames.settings);

function entityLabel(key: string): string {
  const locale = labels.locale.value.split('-')[0] ?? labels.locale.value;
  return (
    draft.bundle.value?.translations[locale]?.entities[key]?.plural ?? labels.entity(key, true)
  );
}

function policy(key: string) {
  return draft.capabilities.data.value?.objectSettingsPolicy?.[key];
}

const entities = computed(() => {
  const value = query.value.trim().toLocaleLowerCase(labels.locale.value);
  return [...(draft.bundle.value?.entities ?? [])]
    .filter(
      (entity) =>
        (policy(entity.key)?.visible ?? !entity.serviceManaged) &&
        !entity.deleted &&
        Boolean(entity.archived) === archivedTab.value,
    )
    .filter(
      (entity) =>
        !value ||
        `${entity.key} ${entityLabel(entity.key)}`
          .toLocaleLowerCase(labels.locale.value)
          .includes(value),
    )
    .sort((left, right) =>
      entityLabel(left.key).localeCompare(entityLabel(right.key), labels.locale.value),
    );
});

function activeFieldCount(key: string): number {
  const entity = draft.bundle.value?.entities.find((item) => item.key === key);
  return entity ? Object.values(entity.fields).filter((field) => !field.archived).length : 0;
}
</script>

<template>
  <ErrorState
    v-if="draft.loaded.error.value"
    :error="draft.loaded.error.value"
    @retry="draft.reload"
  />
  <LoadingState v-else-if="!draft.bundle.value" />
  <div v-else class="page page--wide">
    <PageHeader
      :title="labels.t('objectManager')"
      :breadcrumbs="[{ label: labels.t('settings'), to: settingsRoute }]"
    >
      <template #actions>
        <UButton :to="createRoute">{{ labels.t('metadataNewObject') }}</UButton>
        <ConfigurationTransferMenu />
      </template>
    </PageHeader>

    <div class="mb-4 flex gap-2">
      <UButton
        color="neutral"
        :variant="archivedTab ? 'ghost' : 'soft'"
        @click="archivedTab = false"
        >{{ labels.t('objects') }}</UButton
      ><UButton
        color="neutral"
        :variant="archivedTab ? 'soft' : 'ghost'"
        @click="archivedTab = true"
        >{{ labels.t('archiveTab') }}</UButton
      >
    </div>
    <div class="mb-4 max-w-sm">
      <LocalSearch v-model="query" :placeholder="labels.t('searchObjects')" />
    </div>

    <UCard v-if="entities.length" :ui="{ body: 'p-0 sm:p-0' }" class="data-surface overflow-hidden">
      <div class="table-scroll">
        <table class="w-full text-sm">
          <thead>
            <tr>
              <th>{{ labels.t('object') }}</th>
              <th>{{ labels.t('key') }}</th>
              <th>{{ labels.t('metadataTitleField') }}</th>
              <th>{{ labels.t('fieldCount') }}</th>
              <th>{{ labels.t('tableOpening') }}</th>
              <th>{{ labels.t('state') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="entity in entities" :key="entity.key">
              <td>
                <component
                  :is="policy(entity.key)?.editor === false ? 'span' : RouterLink"
                  class="entity-cell"
                  :to="
                    policy(entity.key)?.editor === false
                      ? undefined
                      : entitySettingsRoute(entity.key)
                  "
                >
                  <span
                    class="entity-icon"
                    :style="{ '--entity-color': entity.ui?.color ?? '#18181b' }"
                  >
                    <AppIcon :name="entity.ui?.icon ?? 'object'" :size="19" />
                  </span>
                  <strong>{{ entityLabel(entity.key) }}</strong>
                </component>
              </td>
              <td>
                <code>{{ entity.key }}</code>
              </td>
              <td>{{ entity.titleField }}</td>
              <td>{{ activeFieldCount(entity.key) }}</td>
              <td>
                {{ recordOpeningLabels[recordOpeningMode(entity.ui?.recordOpening, 'table')] }}
              </td>
              <td>
                <UBadge v-if="entity.persistence === 'system'" color="neutral" variant="soft">
                  {{ labels.t('metadataSystem') }}
                </UBadge>
                <UBadge v-else color="neutral" variant="subtle">{{
                  entity.archived ? labels.t('metadataArchived') : labels.t('active')
                }}</UBadge>
              </td>
              <td class="table-action">
                <UButton
                  color="neutral"
                  variant="ghost"
                  icon="i-tabler-pencil"
                  :to="entitySettingsRoute(entity.key)"
                  :disabled="policy(entity.key)?.editor === false"
                  :aria-label="
                    labels
                      .t('configureNamedResource')
                      .replace('{name}', () => entityLabel(entity.key))
                  "
                />
                <MetadataLifecycleActions
                  v-if="entity.persistence !== 'system'"
                  :target="{ kind: 'object', objectKey: entity.key, key: entity.key }"
                  :archived="entity.archived"
                  :allow-archive="policy(entity.key)?.archive"
                  :allow-delete="policy(entity.key)?.delete"
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </UCard>

    <EmptyState
      v-else
      :message="
        query
          ? labels.t('noSearchResults')
          : archivedTab
            ? labels.t('noArchivedObjects')
            : labels.t('noObjectsYet')
      "
    >
      <p v-if="query" class="text-sm text-muted">{{ labels.t('changeSearch') }}</p>
      <UButton v-else-if="!archivedTab" :to="createRoute">{{
        labels.t('createFirstObject')
      }}</UButton>
    </EmptyState>
  </div>
</template>
