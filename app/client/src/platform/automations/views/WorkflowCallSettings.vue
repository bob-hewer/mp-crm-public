<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useNotifications } from '@core/ui/use-notifications';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { workflowsPort } from '../ports';
import { emptyGraph } from '../application/graph';
import { httpFieldEntries } from '../application/http-fields';
import type { WorkflowDefinition } from '../application/workflows-api';
import type { ReferenceOption } from '../application/reference-options';
import WorkflowKeyValueRows from './WorkflowKeyValueRows.vue';

const props = defineProps<{
  config: Record<string, unknown>;
  workflowId?: string;
  trigger?: WorkflowDefinition['trigger'];
  sources: ReferenceOption[];
}>();
const emit = defineEmits<{
  change: [config: Record<string, unknown>];
  open: [id: string];
  invalid: [value: boolean];
}>();
const { t } = useLabels();
const api = requireInjection(workflowsPort);
const cache = useQueryClient();
const notices = useNotifications();
const list = useQuery({ queryKey: ['workflows'], queryFn: ({ signal }) => api.list(signal) });
const mode = computed(() => String(props.config['mode'] ?? ''));
const rows = computed(() => httpFieldEntries(props.config['inputs']) ?? []);
const selected = computed(() => String(props.config['workflowId'] ?? ''));
function actionScope(trigger: WorkflowDefinition['trigger']) {
  const action = trigger.config['action'];
  return action && typeof action === 'object' && 'scope' in action
    ? action.scope
    : action
      ? 'record'
      : null;
}
const choices = computed(() =>
  (list.data.value?.items ?? [])
    .filter((item) => {
      if (item.id === props.workflowId) return false;
      const trigger = item.publishedTrigger;
      if (!trigger || !item.active) return item.id === selected.value;
      return mode.value === 'inputs'
        ? trigger.kind === 'subworkflow'
        : trigger.kind !== 'subworkflow' &&
            trigger.kind === props.trigger?.kind &&
            trigger.object_key === props.trigger.object_key &&
            actionScope(trigger) === actionScope(props.trigger);
    })
    .map((item) => ({ label: item.name, value: item.id })),
);
const name = ref('');
const busy = ref(false);
function choose(id: string) {
  const fields = list.data.value?.items.find((w) => w.id === id)?.publishedTrigger?.config[
    'inputs'
  ];
  const inputs = Array.isArray(fields)
    ? fields.map((f) => rows.value.find((r) => r.key === f.name) ?? { key: f.name, value: '' })
    : rows.value;
  emit('change', { ...props.config, workflowId: id, inputs });
}
async function create() {
  const inputNames = rows.value.map((row) => row.key);
  if (
    !inputNames.every(
      (key): key is string => typeof key === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key),
    ) ||
    new Set(inputNames).size !== inputNames.length
  ) {
    notices.error(t('workflowCallInvalidNames'));
    return;
  }
  busy.value = true;
  try {
    const id = crypto.randomUUID();
    await api.save(id, 0, {
      format_version: 1,
      name: name.value.trim(),
      trigger: {
        kind: 'subworkflow',
        object_key: null,
        config: { inputs: inputNames.map((name) => ({ name })) },
      },
      graph: emptyGraph(),
    });
    emit('change', { ...props.config, workflowId: id, mode: 'inputs' });
    await cache.invalidateQueries({ queryKey: ['workflows'] });
    emit('open', id);
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="grid gap-3">
    <UFormField :label="t('workflowCallContext')">
      <USelect
        class="w-full"
        :model-value="mode"
        :items="[
          { label: t('workflowCallTriggerContext'), value: 'context' },
          { label: t('workflowCallInputs'), value: 'inputs' },
        ]"
        @update:model-value="emit('change', { mode: $event, inputs: rows })"
      />
    </UFormField>
    <ErrorState v-if="list.error.value" :error="list.error.value" />
    <UFormField v-if="mode" :label="t('workflowCallTarget')">
      <USelect
        class="w-full"
        :model-value="selected"
        :items="choices"
        @update:model-value="choose(String($event))"
      />
    </UFormField>
    <WorkflowKeyValueRows
      v-if="mode === 'inputs'"
      :model-value="rows"
      :sources="sources"
      :label="t('workflowCallInputs')"
      :add-label="t('workflowCallAddInput')"
      @update:model-value="emit('change', { ...config, inputs: $event })"
      @invalid="emit('invalid', $event)"
    />
    <UButton
      v-if="selected"
      variant="outline"
      icon="i-tabler-arrow-right"
      @click="emit('open', selected)"
      >{{ t('workflowCallOpen') }}</UButton
    >
    <template v-if="mode === 'inputs'">
      <UFormField :label="t('workflowCallNewName')">
        <UInput v-model="name" maxlength="120" class="w-full" />
      </UFormField>
      <UButton
        variant="outline"
        icon="i-tabler-plus"
        :loading="busy"
        :disabled="!name.trim()"
        @click="create"
        >{{ t('workflowCallCreateOpen') }}</UButton
      >
    </template>
  </section>
</template>
