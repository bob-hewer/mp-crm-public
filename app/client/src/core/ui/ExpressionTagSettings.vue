<script setup lang="ts">
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import {
  expressionDatePart,
  expressionKind,
  expressionMode,
  type ExpressionTag,
} from '@core/formulas/expression-template';
import { useUiText } from '@core/i18n/ui-text';

type Tag = Omit<ExpressionTag, 'id'>;
const props = defineProps<{
  tag: Tag;
  kinds: readonly Tag['kind'][];
  sources: readonly { label: string; value: string }[];
  copyModes?: boolean;
  valid: (tag: Tag) => boolean;
}>();
const emit = defineEmits<{ close: []; save: [tag: Tag] }>();
const t = useUiText();
const editing = ref<Tag>({ ...props.tag });
const types = computed(() =>
  props.kinds.map((value) => ({ value, label: t(`expressionTag_${value}`) })),
);
const dates = expressionDatePart.options.map((value) => ({
  value,
  label: t(`expressionDate_${value}`),
}));
const modes = computed(() => [
  { value: 'copy_once', label: t('settingsCopyOnce') },
  { value: 'sync', label: t('settingsSynchronize') },
  ...(editing.value.path?.includes('.')
    ? [{ value: 'copy_on_relation_change', label: t('settingsCopyWhenTheRelationChanges') }]
    : []),
]);

function changeKind(value: unknown) {
  const parsed = expressionKind.safeParse(value);
  if (parsed.success && props.kinds.includes(parsed.data)) editing.value = { kind: parsed.data };
}
function setField(value: string) {
  editing.value.path = value;
  if (props.copyModes) editing.value.mode = 'copy_once';
}
function setFormula(value: string) {
  editing.value.expression = value;
}
</script>

<template>
  <UModal open :title="t('expressionEditTag')" @update:open="!$event && emit('close')">
    <template #body>
      <div class="grid min-w-0 gap-3">
        <label class="grid min-w-0 gap-1 text-sm">
          <span>{{ t('type') }}</span>
          <USelect :items="types" :model-value="editing.kind" @update:model-value="changeKind" />
        </label>
        <label v-if="editing.kind === 'text'" class="grid min-w-0 gap-1 text-sm">
          <span>{{ t('expressionTag_text') }}</span>
          <UInput
            :model-value="editing.text ?? ''"
            @update:model-value="editing.text = String($event)"
          />
        </label>
        <label v-else-if="editing.kind === 'number'" class="grid min-w-0 gap-1 text-sm">
          <span>{{ t('fieldConfig_digits') }}</span>
          <UInput
            type="number"
            min="1"
            max="19"
            :model-value="editing.digits ?? 6"
            @update:model-value="editing.digits = Number($event)"
          />
        </label>
        <label v-else-if="editing.kind === 'date'" class="grid min-w-0 gap-1 text-sm">
          <span>{{ t('fieldConfig_format') }}</span>
          <USelect
            :items="dates"
            :model-value="editing.date ?? 'date'"
            @update:model-value="editing.date = expressionDatePart.parse($event)"
          />
        </label>
        <template v-else-if="editing.kind === 'field'">
          <label class="grid min-w-0 gap-1 text-sm">
            <span>{{ t('field') }}</span>
            <USelect
              :items="[...sources]"
              :model-value="editing.path"
              @update:model-value="setField(String($event))"
            />
          </label>
          <label v-if="copyModes" class="grid min-w-0 gap-1 text-sm">
            <span>{{ t('settingsLookupMode') }}</span>
            <USelect
              :items="modes"
              :model-value="editing.mode ?? 'copy_once'"
              @update:model-value="editing.mode = expressionMode.parse($event)"
            />
          </label>
        </template>
        <slot v-else name="formula" :value="editing.expression ?? ''" :update="setFormula" />
      </div>
    </template>
    <template #footer>
      <UButton color="neutral" variant="outline" @click="emit('close')">{{ t('cancel') }}</UButton>
      <UButton :disabled="!valid(editing)" @click="emit('save', editing)">{{ t('save') }}</UButton>
    </template>
  </UModal>
</template>
