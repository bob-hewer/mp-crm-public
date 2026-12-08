<script setup lang="ts">
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import type { FieldSize } from '@core/fields/field-theme';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import ExpressionSourcePicker from './ExpressionSourcePicker.vue';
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
  size?: FieldSize;
  valid: (tag: Tag) => boolean;
}>();
const emit = defineEmits<{ close: []; save: [tag: Tag] }>();
const t = useUiText();
const editing = ref<Tag>({ ...props.tag });
const digits = ref(String(props.tag.digits ?? 6));
const validDigits = computed(() => /^\d{1,2}$/.test(digits.value));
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
  if (parsed.success && props.kinds.includes(parsed.data)) {
    editing.value = { kind: parsed.data };
    digits.value = '6';
  }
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
        <UFormField :label="t('type')" :size="size">
          <USelect :items="types" :model-value="editing.kind" @update:model-value="changeKind" />
        </UFormField>
        <UFormField v-if="editing.kind === 'text'" :label="t('expressionTag_text')" :size="size">
          <UInput
            :model-value="editing.text ?? ''"
            @update:model-value="editing.text = String($event)"
          />
        </UFormField>
        <UFormField
          v-else-if="editing.kind === 'number'"
          :label="t('fieldConfig_digits')"
          :size="size"
        >
          <NumericInput
            v-model="digits"
            maxlength="2"
            @update:model-value="editing.digits = Number($event)"
          />
        </UFormField>
        <UFormField
          v-else-if="editing.kind === 'date'"
          :label="t('fieldConfig_format')"
          :size="size"
        >
          <USelect
            :items="dates"
            :model-value="editing.date ?? 'date'"
            @update:model-value="editing.date = expressionDatePart.parse($event)"
          />
        </UFormField>
        <template v-else-if="editing.kind === 'field'">
          <UFormField :label="t('field')" :size="size">
            <ExpressionSourcePicker
              :items="sources"
              :placeholder="t('field')"
              :model-value="editing.path"
              @update:model-value="setField"
            />
          </UFormField>
          <UFormField v-if="copyModes" :label="t('settingsLookupMode')" :size="size">
            <USelect
              :items="modes"
              :model-value="editing.mode ?? 'copy_once'"
              @update:model-value="editing.mode = expressionMode.parse($event)"
            />
          </UFormField>
        </template>
        <slot v-else name="formula" :value="editing.expression ?? ''" :update="setFormula" />
      </div>
    </template>
    <template #footer>
      <UButton :size="size" color="neutral" variant="outline" @click="emit('close')">{{
        t('cancel')
      }}</UButton>
      <UButton
        :size="size"
        :disabled="!valid(editing) || (editing.kind === 'number' && !validDigits)"
        @click="emit('save', editing)"
        >{{ t('save') }}</UButton
      >
    </template>
  </UModal>
</template>
