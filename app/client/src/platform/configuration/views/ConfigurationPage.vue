<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { LocalizedError } from '@core/i18n/localized-error';
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import { createEntity } from '../application/source-operations';
import EntityEditor from './EntityEditor.vue';
import NavigationEditor from './NavigationEditor.vue';
import TranslationsEditor from './TranslationsEditor.vue';
import ConfigurationSaveStatus from './ConfigurationSaveStatus.vue';
import ConfigurationTransferMenu from './ConfigurationTransferMenu.vue';
const state = useConfigurationDraft();
const { t, locale } = useLabels();
const notices = useNotifications();
const tab = ref('objects');
const object = ref<string>();
const newKey = ref('');
const createOpen = ref(false);
const entity = computed(() =>
  state.bundle.value?.entities.find((item) => item.key === object.value),
);
const types = computed(() => [
  ...(state.capabilities.data.value?.types ?? []),
  ...(state.capabilities.data.value?.derivedTypes ?? []).map((key) => ({ key, formula: false })),
]);
function create() {
  try {
    const bundle = state.bundle.value;
    if (!bundle) return;
    if (bundle.entities.some((item) => item.key === newKey.value))
      throw new LocalizedError('alreadyExists');
    const created = createEntity(bundle, {
      key: newKey.value,
      locale: locale.value,
      singular: newKey.value,
      plural: newKey.value,
      titleFieldLabel: t('name'),
      icon: 'object',
      color: '#18181b',
    });
    state.change(created);
    object.value = newKey.value;
    newKey.value = '';
    createOpen.value = false;
  } catch (error) {
    notices.error(error);
  }
}
</script>
<template>
  <div class="page">
    <PageHeader :title="t('configuration')">
      <template #actions>
        <ConfigurationTransferMenu />
      </template>
    </PageHeader>
    <LoadingState v-if="state.loaded.isPending.value" />
    <ErrorState
      v-else-if="state.loaded.error.value"
      :error="state.loaded.error.value"
      @retry="state.reload"
    />
    <template v-else-if="state.bundle.value">
      <ConfigurationSaveStatus />
      <fieldset class="min-w-0">
        <nav class="mb-5 flex gap-2">
          <UButton
            v-for="item in ['objects', 'navigation', 'translations']"
            :key="item"
            color="neutral"
            :variant="tab === item ? 'soft' : 'ghost'"
            @click="tab = item"
            >{{ t(item) }}</UButton
          >
        </nav>
        <div v-if="tab === 'objects'" class="space-y-5">
          <div class="flex flex-wrap gap-2">
            <USelect
              v-model="object"
              class="min-w-60"
              :items="
                state.bundle.value.entities
                  .filter(
                    (item) =>
                      state.capabilities.data.value?.objectSettingsPolicy?.[item.key]?.visible ??
                      !item.serviceManaged,
                  )
                  .map((item) => item.key)
              "
              :placeholder="t('object')"
            />
            <UButton
              icon="i-tabler-plus"
              :disabled="!state.capabilities.data.value"
              @click="createOpen = true"
              >{{ t('newObject') }}</UButton
            >
          </div>
          <ErrorState
            v-if="state.capabilities.error.value"
            :error="state.capabilities.error.value"
            @retry="state.capabilities.refetch"
          />
          <EntityEditor
            v-if="entity"
            :key="entity.key"
            :entity="entity"
            :bundle="state.bundle.value"
            :types="types"
            @change="state.change"
          />
          <p v-else class="py-12 text-center text-muted">{{ t('chooseObject') }}</p>
        </div>
        <NavigationEditor
          v-else-if="tab === 'navigation'"
          :bundle="state.bundle.value"
          @change="state.change"
        />
        <TranslationsEditor
          v-else-if="tab === 'translations'"
          :bundle="state.bundle.value"
          @change="state.change"
        />
      </fieldset>
    </template>
    <UModal v-model:open="createOpen" :title="t('newObject')">
      <template #body>
        <form class="space-y-4" @submit.prevent="create">
          <UFormField :label="t('key')">
            <UInput
              v-model="newKey"
              pattern="[A-Z][A-Za-z0-9]{0,62}"
              :placeholder="t('metadataObjectKeyExample')"
              required
              class="w-full"
            />
          </UFormField>
          <p class="text-sm text-muted">{{ t('stableKeyHelp') }}</p>
          <UButton type="submit">{{ t('create') }}</UButton>
        </form>
      </template>
    </UModal>
  </div>
</template>
