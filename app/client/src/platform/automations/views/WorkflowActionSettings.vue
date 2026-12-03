<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import AppearancePicker from '@core/ui/AppearancePicker.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { WorkflowDefinition } from '../application/workflows-api';
import { actionScope } from '@core/records/action-scope';
const uiText = useUiText();

const props = defineProps<{
  trigger: WorkflowDefinition['trigger'];
  objects: ObjectDescriptor[];
}>();
const emit = defineEmits<{ change: [trigger: WorkflowDefinition['trigger']] }>();
const action = computed<Record<string, unknown>>(() => {
  const value = props.trigger.config['action'];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
});
const placements = computed(() => {
  const value = action.value['placements'];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is { surface: string; position: number } =>
      typeof item === 'object' &&
      item !== null &&
      typeof item.surface === 'string' &&
      typeof item.position === 'number',
  );
});
const scope = computed(
  () =>
    action.value['scope'] ??
    (action.value['target'] === 'entity' ? 'object' : action.value['target']) ??
    'record',
);
const position = computed(
  () =>
    action.value['position'] ??
    placements.value.find((item) => actionScope(item.surface) === scope.value)?.position ??
    placements.value[0]?.position ??
    10,
);
function update(key: string, value: unknown) {
  const next: Record<string, unknown> = {
    key: 'action',
    label: translateUi('automationsRun'),
    mode: 'button_api',
    scope: scope.value,
    position: position.value,
    icon: 'bolt',
    color: '#3b82f6',
    ...action.value,
    [key]: value,
  };
  delete next['target'];
  delete next['placements'];
  delete next['grouped'];
  emit('change', {
    ...props.trigger,
    object_key: key === 'object_key' ? String(value) : props.trigger.object_key,
    config: { ...props.trigger.config, action: next },
  });
}
</script>
<template>
  <details class="mb-4 rounded-xl border border-default p-4" open>
    <summary class="cursor-pointer font-medium">
      {{ uiText('automationsActionAndButtonSettings') }}
    </summary>
    <div class="mt-4 grid gap-4 md:grid-cols-3">
      <label
        >{{ uiText('object')
        }}<USelect
          :model-value="String(action['object_key'] ?? '')"
          :items="objects.map((object) => ({ value: object.key, label: object.key }))"
          :placeholder="uiText('trashSelectObject')"
          :aria-label="uiText('automationsActionObject')"
          @update:model-value="update('object_key', $event)"
      /></label>
      <label
        >{{ uiText('automationsActionKey')
        }}<UInput
          :model-value="String(action['key'] ?? '')"
          maxlength="64"
          :placeholder="uiText('actionKeyExample')"
          @update:model-value="update('key', $event)"
      /></label>
      <label
        >{{ uiText('automationsButtonText')
        }}<UInput
          :model-value="String(action['label'] ?? '')"
          maxlength="120"
          @update:model-value="update('label', $event)"
      /></label>
      <label
        >{{ uiText('automationsLaunchMethod')
        }}<USelect
          :model-value="String(action['mode'] ?? 'button_api')"
          :items="[
            { value: 'button', label: uiText('automationsButton') },
            { value: 'api', label: 'API' },
            { value: 'button_api', label: uiText('automationsAPIAndButton') },
          ]"
          :aria-label="uiText('automationsLaunchMethod')"
          @update:model-value="update('mode', $event)"
      /></label>
      <label
        >{{ uiText('automationsScope')
        }}<USelect
          :model-value="String(scope)"
          :items="[
            { value: 'object', label: uiText('object') },
            { value: 'record', label: uiText('record') },
            { value: 'selection', label: uiText('automationsMultipleRecords') },
          ]"
          :aria-label="uiText('automationsScope')"
          @update:model-value="update('scope', $event)"
      /></label>
      <div>
        <span class="mb-1 block text-sm">{{ uiText('iconAndColor') }}</span
        ><AppearancePicker
          :icon="String(action['icon'] ?? 'bolt')"
          :color="String(action['color'] ?? '#3b82f6')"
          @update:icon="update('icon', $event)"
          @update:color="update('color', $event)"
        />
      </div>
      <label
        >{{ uiText('automationsAppearance')
        }}<USelect
          :model-value="String(action['variant'] ?? 'outline')"
          :items="[
            { value: 'outline', label: uiText('automationsOutline') },
            { value: 'solid', label: uiText('automationsSolid') },
            { value: 'soft', label: uiText('automationsSoftFill') },
            { value: 'ghost', label: uiText('automationsBorderless') },
            { value: 'link', label: uiText('fieldType_url') },
          ]"
          :aria-label="uiText('automationsButtonAppearance')"
          @update:model-value="update('variant', $event)"
      /></label>
      <label
        >{{ uiText('automationsButtonStyle')
        }}<USelect
          :model-value="action['icon_only'] === true ? 'icon' : 'full'"
          :items="[
            { value: 'full', label: uiText('automationsIconAndText') },
            { value: 'icon', label: uiText('automationsIconOnly') },
          ]"
          :aria-label="uiText('automationsButtonStyle')"
          @update:model-value="update('icon_only', $event === 'icon')"
      /></label>
      <label
        >{{ uiText('automationsPosition')
        }}<UInput
          type="number"
          min="-100"
          max="100"
          :model-value="Number(position)"
          @update:model-value="update('position', Number($event))"
      /></label>
    </div>
    <p class="mt-3 text-xs text-muted">
      {{ uiText('automationsObjectActionsAppearInAllListViews') }}
    </p>
  </details>
</template>
<style scoped>
label {
  display: grid;
  gap: 0.25rem;
  font-size: 0.875rem;
}
</style>
