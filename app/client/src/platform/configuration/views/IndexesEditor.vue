<script setup lang="ts">
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { computed } from 'vue';
import { cloneJson, type EntitySource } from '../application/contracts';
import { useLabels } from '@core/i18n/use-labels';
const props = defineProps<{
  entity: EntitySource;
}>();
const emit = defineEmits<{
  change: [entity: EntitySource];
}>();
const { t } = useLabels();
const indexes = computed(() => props.entity.indexes ?? []);
const fields = computed(() =>
  Object.entries(props.entity.fields)
    .filter(
      ([, field]) =>
        !field.archived &&
        !field.formula?.enabled &&
        ![
          'relation',
          'relation_many',
          'lookup',
          'rollup',
          'multi_enum',
          'multi_url',
          'multi_email',
          'multi_phone',
          'string_array',
        ].includes(field.type),
    )
    .map(([key]) => key),
);
function update(index: number, patch: Partial<NonNullable<EntitySource['indexes']>[number]>) {
  const entity = cloneJson(props.entity);
  const item = entity.indexes?.[index];
  if (item) {
    Object.assign(item, patch);
    emit('change', entity);
  }
}
function remove(index: number) {
  const entity = cloneJson(props.entity);
  entity.indexes = indexes.value.filter((_, position) => position !== index);
  emit('change', entity);
}
function add() {
  const entity = cloneJson(props.entity);
  entity.indexes = [
    ...indexes.value,
    {
      key: `index${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`,
      fields: [],
      unique: false,
    },
  ];
  emit('change', entity);
}
function selectedFields(index: number, value: unknown) {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string'))
    update(index, { fields: value as string[] });
}
</script>
<template>
  <div class="space-y-3">
    <div
      v-for="(index, position) in indexes"
      :key="position"
      class="flex flex-wrap items-center gap-3 rounded-lg border border-default p-3"
    >
      <UInput
        :model-value="index.key"
        :aria-label="t('key')"
        @update:model-value="update(position, { key: String($event) })"
      />
      <USelect
        :model-value="index.fields"
        :items="fields"
        multiple
        :placeholder="t('fields')"
        class="grow"
        @update:model-value="selectedFields(position, $event)"
      />
      <UCheckbox
        :model-value="index.unique ?? false"
        :disabled="index.method === 'gin_trgm'"
        :label="t('unique')"
        @update:model-value="update(position, { unique: $event === true })"
      />
      <UButton
        icon="i-tabler-x"
        color="neutral"
        variant="ghost"
        :aria-label="t('remove')"
        @click="remove(position)"
      />
    </div>
    <UButton icon="i-tabler-plus" color="neutral" variant="outline" @click="add">{{
      t('add')
    }}</UButton>
  </div>
</template>
