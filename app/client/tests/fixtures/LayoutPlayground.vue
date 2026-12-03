<script setup lang="ts">
import { computed, ref } from 'vue';
import LayoutEditor from '../../src/platform/configuration/views/LayoutEditor.vue';
import type {
  ConfigurationBundle,
  EntitySource,
} from '../../src/platform/configuration/application/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
const props = defineProps<{ metadata: ObjectDescriptor; layout: LayoutDocument }>();
const emit = defineEmits<{ preview: [layout: LayoutDocument] }>();
const entity: EntitySource = {
  formatVersion: 2,
  key: props.metadata.key,
  titleField: 'name',
  access: { ownerField: 'assignee' },
  fields: Object.fromEntries(
    props.metadata.fields.map((field) => [
      field.key,
      { type: field.type, required: field.required },
    ]),
  ),
};
const bundle = ref<ConfigurationBundle>({
  formatVersion: 1,
  entities: [entity],
  layouts: [props.layout],
  navigation: [],
  translations: {},
});
const current = computed(
  () => bundle.value.layouts.find((layout) => layout.kind === 'detail') ?? props.layout,
);
</script>
<template>
  <button @click="emit('preview', current)">Preview edited layout</button>
  <LayoutEditor :bundle="bundle" :entity="entity" @change="bundle = $event" />
</template>
