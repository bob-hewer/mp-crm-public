<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { useUiText } from '@core/i18n/ui-text';
import { computed, inject, ref, shallowRef } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { useSession } from '@core/auth/use-session';
import { sessionPort } from '@core/runtime/ports';
import { pipelinesPort, type Pipelines } from '@core/pipelines/pipelines-api';
import { newStage } from '@core/pipelines/pipeline-editing';
import { cloneJson } from '@core/value/clone-json';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();

const props = defineProps<{
  objectKey: string;
  statusField: string;
  columnPosition?: { anchor: string; side: 'left' | 'right' };
  prepare?: () => Promise<boolean>;
}>();
const emit = defineEmits<{ saved: [] }>();
const api = inject(pipelinesPort, undefined);
const session = inject(sessionPort, undefined) ? useSession() : undefined;
const cache = useQueryClient();
const open = ref(false);
const busy = ref(false);
const source = shallowRef<Pipelines>();
const error = shallowRef<unknown>();
const modelId = ref('');
const label = ref('');
const models = computed(() => (source.value?.pipelines ?? []).filter((m) => m.active));
async function load() {
  if (!api || busy.value) return;
  open.value = true;
  busy.value = true;
  source.value = undefined;
  error.value = undefined;
  try {
    const data = await api.settings(props.objectKey);
    if (data.statusField !== props.statusField)
      throw new LocalizedError('pipelinesColumnFieldIsNotLinkedToA');
    source.value = data;
    modelId.value = models.value.find((m) => m.isDefault)?.id ?? models.value[0]?.id ?? '';
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
async function save() {
  if (!api || !source.value || !modelId.value || !label.value.trim() || busy.value) return;
  busy.value = true;
  error.value = undefined;
  try {
    if (props.prepare && !(await props.prepare())) return;
    const draft = cloneJson(source.value.pipelines);
    const model = draft.find((m) => m.id === modelId.value)!;
    const stage = newStage(model, label.value.trim());
    model.stages.push(stage);
    await api.save(
      props.objectKey,
      source.value.revision,
      draft,
      props.statusField,
      stage.key,
      props.columnPosition,
    );
    open.value = false;
    label.value = '';
    emit('saved');
    await cache.invalidateQueries({ queryKey: ['pipelines', props.objectKey] });
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <UButton
    v-if="api && session?.administrativeAccess('settings', 'update')"
    variant="outline"
    icon="i-tabler-plus"
    size="sm"
    @click="
      label = '';
      load();
    "
    >{{ uiText('settingsCreateStageAndColumn') }}</UButton
  >
  <UModal v-model:open="open" :title="uiText('settingsNewKanbanStage')" :dismissible="!busy">
    <template #body>
      <ErrorState v-if="error" :error="error" @retry="load" />
      <form class="space-y-3" @submit.prevent="save">
        <USelect
          v-if="models.length > 1"
          v-model="modelId"
          :aria-label="uiText('pipelinesStageModel')"
          :items="models.map((m) => ({ label: m.name, value: m.id }))"
        />
        <UInput
          v-model="label"
          :aria-label="uiText('pipelinesStageName')"
          :placeholder="uiText('pipelinesStageName')"
          :maxlength="120"
          autofocus
          class="w-full"
        />
      </form>
    </template>
    <template #footer>
      <UButton color="neutral" variant="ghost" :disabled="busy" @click="open = false">{{
        uiText('cancel')
      }}</UButton>
      <UButton :disabled="!source || !modelId || !label.trim()" :loading="busy" @click="save">{{
        uiText('create')
      }}</UButton>
    </template>
  </UModal>
</template>
