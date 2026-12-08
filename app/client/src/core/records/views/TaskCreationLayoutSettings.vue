<script setup lang="ts">
import FieldTheme from '@core/fields/FieldTheme.vue';
import { useUiText } from '@core/i18n/ui-text';

import { computed, inject, ref, shallowRef, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { layoutEditorPort, recordLayoutAuthoringPort } from '@core/runtime/ports';
import { cardTitleLayout, migrateRecordLayout } from '@core/layouts/widget-layout';
import { taskFixedFields, taskScopedLayout } from '@core/layouts/task-field-scopes';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { useLayout } from '../use-record-queries';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
const uiText = useUiText();

const props = defineProps<{ metadata: ObjectDescriptor; list?: string; board?: string }>();
const editor = inject(layoutEditorPort);
const authoring = inject(recordLayoutAuthoringPort);
const open = ref(false);
const query = useLayout('Task', 'detail', () => open.value && !props.metadata.detailLayout);
const base = computed(() => props.metadata.detailLayout ?? query.data.value);
const edited = shallowRef<LayoutDocument>();
watch([open, () => props.list, () => props.board, () => !!base.value], () => {
  if (!open.value || !base.value || !props.list) {
    edited.value = undefined;
    return;
  }
  const source = editor?.layout(base.value, props.metadata, props.list) ?? base.value;
  edited.value = taskScopedLayout(
    cardTitleLayout(
      migrateRecordLayout(source, [], props.metadata.fields),
      props.metadata.titleField,
    ),
    props.list,
    props.board,
  );
});
</script>
<template>
  <UButton
    v-if="!open && list"
    type="button"
    icon="i-tabler-settings"
    variant="ghost"
    @click="open = true"
    >{{ uiText('recordsConfigureTaskFields') }}</UButton
  >
  <ErrorState
    v-if="open && !edited && query.error.value"
    :error="query.error.value"
    @retry="query.refetch()"
  />
  <LoadingState v-else-if="open && !edited" />
  <FieldTheme size="md" settings>
    <component
      v-if="open && edited && authoring"
      :is="authoring"
      :key="list + '/' + board"
      :metadata="metadata"
      :layout="edited"
      :base-layout="base"
      :selected="edited.main?.id"
      :task-template="list"
      :task-board-id="board"
      :fixed-fields="taskFixedFields"
      v-model:panel-open="open"
      @update:layout="edited = $event"
    />
  </FieldTheme>
</template>
