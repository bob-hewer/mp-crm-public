<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { useLabels } from '@core/i18n/use-labels';
import type { ConfigurationBundle, EntitySource } from '../application/contracts';
import { ownershipChoices, setObjectOwnership } from '../application/ownership-settings';
const uiText = useUiText();

const props = defineProps<{
  bundle: ConfigurationBundle;
  entity: EntitySource;
  saving?: boolean;
}>();
const emit = defineEmits<{ save: [bundle: ConfigurationBundle] }>();
const labels = useLabels();
const owner = computed(() => props.entity.access?.ownerField);
const choices = computed(() => ownershipChoices(props.entity));
const createField = '__new__';
const selected = ref(createField);
const error = ref('');
watch(selected, () => {
  error.value = '';
});
const managed = computed(
  () => props.entity.serviceManaged || props.entity.persistence === 'system',
);
const disabled = computed(
  () => props.saving || managed.value || props.entity.archived || props.entity.deleted,
);
watch(
  () => [props.entity.key, owner.value, ...choices.value],
  (_value, previous) => {
    if (owner.value) selected.value = owner.value;
    else if (previous?.[0] !== props.entity.key || !choices.value.includes(selected.value))
      selected.value = choices.value.find((key) => /^assignee\d*$/.test(key)) ?? createField;
    error.value = '';
  },
  { immediate: true },
);
const items = computed(() => [
  { value: createField, label: translateUi('settingsCreateAnAssigneeField') },
  ...[...new Set([...choices.value, ...(owner.value ? [owner.value] : [])])].map((key) => ({
    value: key,
    label: `${labels.field(props.entity.key, key)} · ${key}`,
  })),
]);
function toggle(enabled: boolean) {
  if (disabled.value) return;
  error.value = '';
  try {
    emit(
      'save',
      setObjectOwnership(
        props.bundle,
        props.entity.key,
        enabled,
        labels.locale.value,
        selected.value === createField ? '' : selected.value,
      ),
    );
  } catch (cause) {
    error.value = publicErrorDescription(cause);
  }
}
</script>

<template>
  <div class="grid gap-3" data-object-ownership>
    <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="error">
      <UCheckbox
        :model-value="Boolean(owner)"
        :disabled="disabled"
        :aria-invalid="invalid || undefined"
        :aria-describedby="describedBy"
        :label="uiText('metadataAssignee')"
        :description="uiText('settingsAssignAUserAndApplyAccessRules')"
        @update:model-value="toggle($event === true)"
      />
      <UFormField
        v-if="owner || choices.length"
        class="max-w-md"
        :label="uiText('settingsAssigneeField')"
        :error="error || undefined"
        :ui="{ error: 'sr-only' }"
      >
        <USelect
          class="w-full"
          v-model="selected"
          :items="items"
          :disabled="disabled || Boolean(owner)"
          :aria-invalid="invalid || undefined"
          :aria-describedby="describedBy"
          :aria-label="uiText('settingsAssigneeField')"
        />
      </UFormField>
    </FieldErrorTooltip>
    <p class="m-0 text-xs text-muted">
      {{
        managed
          ? uiText('settingsSystemManagedSetting')
          : uiText('settingsNewRecordsAreAssignedToTheirCreator')
      }}
    </p>
  </div>
</template>
