<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { useDraftUnloadGuard } from '@core/forms/use-draft-unload-guard';
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { useRouter } from 'vue-router';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import { entitySettingsRoute, namedRoute, routeNames } from '@core/routing/routes';
import { useLabels } from '@core/i18n/use-labels';
import AppearancePicker from '@core/ui/AppearancePicker.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import type { ContextConfigurationRequest } from '@core/runtime/ports';
import { appendMenuObject } from '@core/shell/navigation-authoring';
import { createEntity } from '../application/source-operations';
import { useConfigurationDraft } from '../application/use-configuration-draft';
const uiText = useUiText();

const props = defineProps<{
  embedded?: boolean;
  navigation?: ContextConfigurationRequest['navigation'];
}>();
const emit = defineEmits<{ created: [key: string] }>();
const router = useRouter();
const labels = useLabels();
const draft = useConfigurationDraft();
const key = ref('');
const singular = ref('');
const plural = ref('');
const initialTitleFieldLabel = translateUi('name');
const titleFieldLabel = ref(initialTitleFieldLabel);
const icon = ref('object');
const color = ref('#18181b');
useDraftUnloadGuard(() =>
  Boolean(
    key.value ||
    singular.value ||
    plural.value ||
    titleFieldLabel.value !== initialTitleFieldLabel ||
    icon.value !== 'object' ||
    color.value !== '#18181b',
  ),
);
const error = shallowRef<unknown>();
const errorMessage = computed(() =>
  error.value ? publicErrorDescription(error.value) : undefined,
);
const keyError = ref('');
const keyInput = ref<{ inputRef?: HTMLInputElement }>();
const actions = ref<HTMLElement>();
watch(key, () => {
  keyError.value = '';
});
const settingsRoute = namedRoute(routeNames.settings);
const managerRoute = namedRoute(routeNames.entityManager);

function normalizeKey(value: string): string {
  const compact = value.replace(/[^A-Za-z0-9]/g, '');
  return compact ? `${compact.charAt(0).toUpperCase()}${compact.slice(1)}` : '';
}

async function submit() {
  const bundle = draft.bundle.value;
  if (!bundle) return;
  error.value = undefined;
  keyError.value = '';
  const normalized = normalizeKey(key.value);
  if (bundle.entities.some((entity) => entity.key === normalized && !entity.deleted)) {
    keyError.value = translateUi('alreadyExists');
    await nextTick();
    keyInput.value?.inputRef?.focus();
    return;
  }
  try {
    const created = createEntity(bundle, {
      key: normalized,
      locale: labels.locale.value,
      singular: singular.value,
      plural: plural.value,
      titleFieldLabel: titleFieldLabel.value,
      icon: icon.value,
      color: color.value,
    });
    const placement = props.navigation;
    if (placement) {
      created.navigation = appendMenuObject(
        created.navigation ?? placement.entries,
        normalized,
        plural.value.trim(),
        placement.parentId,
      );
    }
    if (await draft.save(created, draft.revision.value, { restoreOnFailure: true })) {
      if (props.embedded) emit('created', normalized);
      else await router.push(entitySettingsRoute(normalized));
    } else error.value = draft.saveError.value;
  } catch (cause) {
    error.value = cause;
  }
  if (error.value) {
    await nextTick();
    actions.value?.querySelector<HTMLButtonElement>('button')?.focus();
  }
}
</script>

<template>
  <ErrorState
    v-if="draft.loaded.error.value"
    :error="draft.loaded.error.value"
    @retry="draft.reload"
  />
  <LoadingState v-else-if="!draft.bundle.value" />
  <div v-else :class="embedded ? undefined : 'page page--form'">
    <PageHeader
      v-if="!embedded"
      :title="uiText('metadataNewObject')"
      :breadcrumbs="[
        { label: labels.t('settings'), to: settingsRoute },
        { label: uiText('objectManager'), to: managerRoute },
      ]"
    >
      <template #actions>
        <UButton color="neutral" variant="outline" :to="managerRoute">{{
          labels.t('cancel')
        }}</UButton>
      </template>
    </PageHeader>

    <form class="settings-grid" @submit.prevent="submit">
      <UFormField :label="uiText('key')" :error="keyError || undefined" :ui="{ error: 'sr-only' }">
        <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="keyError">
          <UInput
            class="w-full"
            ref="keyInput"
            v-model="key"
            required
            :placeholder="uiText('objectKeyCompanyExample')"
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            @blur="key = normalizeKey(key)"
          />
        </FieldErrorTooltip>
      </UFormField>
      <UFormField :label="uiText('label')">
        <UInput
          class="w-full"
          v-model="singular"
          required
          :placeholder="uiText('settingsContact')"
        />
      </UFormField>
      <UFormField :label="uiText('pluralName')">
        <UInput
          class="w-full"
          v-model="plural"
          required
          :placeholder="uiText('settingsContacts')"
        />
      </UFormField>
      <UFormField :label="uiText('settingsTitleFieldLabel')">
        <UInput class="w-full" v-model="titleFieldLabel" required />
      </UFormField>
      <div class="field">
        <span>{{ uiText('iconAndColor') }}</span>
        <AppearancePicker v-model:icon="icon" v-model:color="color" />
      </div>
      <div ref="actions" class="form-actions settings-grid__actions">
        <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="errorMessage">
          <UButton
            type="submit"
            :loading="draft.busy.value"
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            >{{ labels.t('create') }}</UButton
          >
        </FieldErrorTooltip>
      </div>
    </form>
  </div>
</template>
