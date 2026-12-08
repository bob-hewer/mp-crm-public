<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import { ApiError } from '@core/http/errors';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { pageValidation } from '@core/ui/page-validation';
import { usePageMessage } from '@core/ui/page-messages';
import { useLabels } from '@core/i18n/use-labels';
import type { EntitySource } from '../application/contracts';
import { nextUniqueIndexKey, uniqueFieldAllowed } from '../application/source-operations';

const props = defineProps<{
  entity: EntitySource;
  fieldLabel: (key: string) => string;
  saving?: boolean;
  persist: (entity: EntitySource) => Promise<void>;
}>();
const message = usePageMessage();
const pending = ref(false);
const fieldError = ref('');
let revision = 0;
const { t } = useLabels();
const sets = computed(() =>
  (props.entity.indexes ?? []).filter((i) => i.unique && i.fields.length > 1),
);
const options = computed(() =>
  Object.entries(props.entity.fields)
    .filter(([, field]) => !field.archived && !field.deleted && uniqueFieldAllowed(field, true))
    .map(([value]) => ({ value, label: props.fieldLabel(value) })),
);
const editing = ref<string>();
const selected = ref<string[]>([]);
const valid = computed(
  () =>
    selected.value.length > 1 &&
    selected.value.every((key) => options.value.some((option) => option.value === key)) &&
    !sets.value.some(
      (i) =>
        i.key !== editing.value &&
        i.fields.length === selected.value.length &&
        i.fields.every((key) => selected.value.includes(key)),
    ),
);
function reset() {
  revision++;
  fieldError.value = '';
  message.clear();
  editing.value = undefined;
  selected.value = [];
}
watch(() => props.entity.key, reset);
watch(selected, () => {
  fieldError.value = '';
  message.clear();
});
async function save(entity: EntitySource) {
  if (pending.value || props.saving) return false;
  const attempt = revision;
  pending.value = true;
  try {
    await props.persist(entity);
    return attempt === revision;
  } catch (error) {
    if (attempt !== revision) return false;
    const validation = pageValidation(error, t, props.fieldLabel);
    fieldError.value = validation?.field === 'indexes' ? validation.description : '';
    message.show(
      'error',
      t(validation ? 'pageValidationTitle' : 'error'),
      validation?.description ??
        (error instanceof ApiError && error.status > 0
          ? error.message
          : publicErrorDescription(error)),
    );
    return false;
  } finally {
    pending.value = false;
  }
}
async function apply() {
  if (!valid.value || props.saving) return;
  const indexes = props.entity.indexes ?? [];
  const fields = [...selected.value];
  const saved = await save({
    ...props.entity,
    indexes: editing.value
      ? indexes.map((i) => (i.key === editing.value ? { ...i, fields } : i))
      : [
          ...indexes,
          { key: nextUniqueIndexKey(props.entity, fields.join('')), fields, unique: true },
        ],
  });
  if (saved) reset();
}
async function remove(key: string) {
  const saved = await save({
    ...props.entity,
    indexes: props.entity.indexes?.filter((i) => i.key !== key),
  });
  if (saved && editing.value === key) reset();
}
</script>
<template>
  <section class="grid gap-2 p-3" :aria-label="t('uniqueFieldSets')">
    <h3>{{ t('uniqueFieldSets') }}</h3>
    <div v-for="index in sets" :key="index.key" class="flex items-center gap-2">
      <span>{{ index.fields.map(fieldLabel).join(', ') }}</span>
      <UButton
        icon="i-tabler-pencil"
        color="neutral"
        variant="ghost"
        :aria-label="t('edit')"
        :disabled="saving || pending"
        @click="
          editing = index.key;
          selected = [...index.fields];
        "
      />
      <UButton
        icon="i-tabler-x"
        color="neutral"
        variant="ghost"
        :aria-label="t('remove')"
        :disabled="saving || pending"
        @click="remove(index.key)"
      />
    </div>
    <UFormField :label="t('fields')" :error="fieldError || false" :ui="{ error: 'sr-only' }">
      <USelectMenu
        v-model="selected"
        multiple
        value-key="value"
        class="w-80 max-w-full"
        :items="options"
        :disabled="saving || pending"
        :placeholder="t('fields')"
      />
    </UFormField>
    <div class="flex gap-2">
      <UButton
        :disabled="saving || pending || !valid"
        color="neutral"
        variant="outline"
        @click="apply"
      >
        {{ editing ? t('apply') : t('add') }}
      </UButton>
      <UButton
        v-if="editing"
        :disabled="saving || pending"
        color="neutral"
        variant="ghost"
        @click="reset"
        >{{ t('cancel') }}</UButton
      >
    </div>
  </section>
</template>
