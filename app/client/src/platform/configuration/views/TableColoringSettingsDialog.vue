<script setup lang="ts">
import FieldTheme from '@core/fields/FieldTheme.vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { computed, ref, shallowRef, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { useUiText } from '@core/i18n/ui-text';
import { ApiError } from '@core/http/errors';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import ColoringEditor from '@core/presentation/ColoringEditor.vue';
import type { Coloring } from '@core/presentation/coloring';
import { requireInjection } from '@core/runtime/injection';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import { configurationPort } from '../ports';

const props = defineProps<{ metadata: ObjectDescriptor; mode: 'field' | 'conditions' }>();
const emit = defineEmits<{ close: [] }>();
const uiText = useUiText();
const { api } = requireInjection(configurationPort);
const cache = useQueryClient();
const queryKey = computed(() => ['configuration', 'table-coloring', props.metadata.key]);
const settings = useQuery({
  queryKey,
  queryFn: ({ signal }) => api.tableColoring(props.metadata.key, signal),
});
const revision = ref<string>();
const draft = shallowRef<Coloring>();
const busy = ref(false);
const saveError = shallowRef<unknown>();
watch(
  [settings.data, settings.isFetching],
  ([current, fetching]) => {
    if (!current || fetching || revision.value !== undefined) return;
    revision.value = current.revision;
    draft.value = current.coloring ?? undefined;
  },
  { immediate: true },
);

async function save() {
  if (busy.value || revision.value === undefined) return;
  busy.value = true;
  saveError.value = undefined;
  try {
    const result = await api.saveTableColoring(
      props.metadata.key,
      revision.value,
      draft.value ?? null,
    );
    cache.setQueryData(queryKey.value, result);
    emit('close');
  } catch (error) {
    saveError.value = error;
    if (error instanceof ApiError && error.status === 409)
      void cache.invalidateQueries({ queryKey: queryKey.value, refetchType: 'none' });
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <FieldTheme size="md" settings>
    <UModal
      open
      :title="uiText(mode === 'field' ? 'settingsColorByField' : 'settingsColorByConditions')"
      :dismissible="!busy"
      :ui="{ content: 'sm:max-w-3xl' }"
      @update:open="!$event && emit('close')"
    >
      <template #body>
        <ColoringEditor
          v-if="revision !== undefined"
          v-model="draft"
          :metadata="metadata"
          :mode="mode"
        />
        <ErrorState
          v-else-if="settings.error.value"
          :error="settings.error.value"
          @retry="settings.refetch()"
        />
        <LoadingState v-else />
        <ErrorState v-if="saveError" :error="saveError" />
      </template>
      <template #footer>
        <UButton color="neutral" variant="ghost" :disabled="busy" @click="emit('close')">
          {{ uiText('cancel') }}
        </UButton>
        <UButton class="ml-auto" :loading="busy" :disabled="revision === undefined" @click="save">
          {{ uiText('save') }}
        </UButton>
      </template>
    </UModal>
  </FieldTheme>
</template>
