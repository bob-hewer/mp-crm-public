<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { blocksCachedData } from '@core/http/errors';
import { responseCommitIds } from '@core/http/commit-receipts';
import { createCommandKey } from '@core/http/idempotency-key';
import { invalidateRecords } from '@core/query/invalidation';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { recordTitle } from '@core/records/record-title';
import { tagColor, tagObjectKey } from '@core/records/tags';
import { useObject } from '@core/records/use-record-queries';
import { useRecordList } from '@core/records/use-record-list';
import { useRecordActions } from '@core/records/use-record-actions';
import { tasksRoute, taskTagRoute } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import AppIcon from '@core/ui/AppIcon.vue';
import ColorPicker from '@core/ui/ColorPicker.vue';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
import { useRecordValidation } from '@core/forms/record-validation';
import { useNotifications } from '@core/ui/use-notifications';
const uiText = useUiText();
const metadata = useObject(tagObjectKey);
const descriptor = computed(() =>
  blocksCachedData(metadata.error.value) ? undefined : metadata.data.value,
);
const list = useRecordList(tagObjectKey, () => !!descriptor.value, descriptor);
const page = list.page;
const cache = useQueryClient();
const api = requireInjection(recordsPort);
const actions = useRecordActions();
const notices = useNotifications();
const dialog = ref<{ record?: RecordEnvelope; original: RecordValues }>();
const validation = useRecordValidation(() => tagObjectKey);
const removing = ref<RecordEnvelope>();
const name = ref('');
const color = ref('#64748b');
const isPrivate = ref(false);
const creating = ref(false);
const busy = computed(() => creating.value || actions.busy.value);
const writable = computed(() => {
  const schemas = descriptor.value?.valuesSchemas;
  return (dialog.value?.record ? schemas?.patch : schemas?.create)?.properties ?? {};
});
let attempt: { values: string; key: string } | undefined;

function edit(record?: RecordEnvelope) {
  validation.clear();
  name.value = record ? recordTitle(record, 'name') : '';
  color.value = (record && tagColor(record)) || '#64748b';
  isPrivate.value = record?.values['isPrivate'] === true;
  dialog.value = {
    record,
    original: { name: name.value.trim(), color: color.value, isPrivate: isPrivate.value },
  };
  attempt = undefined;
}

async function save() {
  const model = descriptor.value;
  const intent = dialog.value;
  if (!intent || !model || busy.value || !name.value.trim()) return;
  validation.clear();
  const values: RecordValues = Object.fromEntries(
    Object.entries({
      name: name.value.trim(),
      color: color.value,
      isPrivate: isPrivate.value,
    }).filter(
      ([key, value]) =>
        Object.hasOwn(writable.value, key) && (!intent.record || intent.original[key] !== value),
    ),
  );
  try {
    if (intent.record) {
      if (
        !Object.keys(values).length ||
        (await actions.update(
          intent.record,
          values,
          model.modelRevision,
          true,
          undefined,
          undefined,
          { errorMode: 'throw' },
        ))
      )
        dialog.value = undefined;
      return;
    }
    creating.value = true;
    const signature = JSON.stringify(values);
    if (attempt?.values !== signature) attempt = { values: signature, key: createCommandKey() };
    const record = await api.create(tagObjectKey, model.modelRevision, values, attempt.key);
    await invalidateRecords(
      cache,
      { [tagObjectKey]: [record.id] },
      undefined,
      new Set(),
      responseCommitIds(record),
    );
    dialog.value = undefined;
    list.offset.value = 0;
  } catch (error) {
    if (!validation.report(error)) notices.error(error);
  } finally {
    creating.value = false;
  }
}

async function remove() {
  const model = descriptor.value;
  if (!model || !removing.value) return;
  await actions.remove(removing.value, model.modelRevision, () => {
    removing.value = undefined;
    list.offset.value = 0;
  });
}
</script>

<template>
  <div class="page page--wide object-list-page">
    <PageHeader
      :title="uiText('relationDisplayTags')"
      :breadcrumbs="[{ label: uiText('tasksWorkspace'), to: tasksRoute() }]"
    >
      <template #actions>
        <LocalSearch
          v-model="list.searchInput.value"
          size="sm"
          class="me-auto"
          :aria-label="uiText('tasksSearchTags')"
          :placeholder="uiText('search')"
        />
        <UButton
          v-if="descriptor?.actions['create']"
          size="sm"
          icon="i-tabler-plus"
          @click="edit()"
          >{{ uiText('tasksNewTag') }}</UButton
        >
      </template>
    </PageHeader>
    <ErrorState
      v-if="metadata.error.value || page.error.value"
      :error="metadata.error.value ?? page.error.value"
      @retry="descriptor ? page.refetch() : metadata.refetch()"
    />
    <LoadingState v-else-if="!page.data.value" />
    <template v-else>
      <ul v-if="page.data.value.items.length" class="divide-y divide-border border-y border-border">
        <li
          v-for="tag in page.data.value.items"
          :key="tag.id"
          class="flex min-h-11 items-center gap-2 px-1 py-1"
        >
          <RouterLink :to="taskTagRoute(tag.id)" class="group flex min-w-0 items-center gap-1">
            <OptionPill
              :label="recordTitle(tag, 'name')"
              :color="tagColor(tag)"
              class="max-w-72 group-hover:underline"
            />
            <span v-if="tag.values['isPrivate'] === true" :title="uiText('tasksPrivateTag')">
              <AppIcon name="lock" :size="13" class="text-muted" />
            </span>
          </RouterLink>
          <div class="ml-auto flex">
            <UButton
              v-if="descriptor?.actions['update']"
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-tabler-pencil"
              :aria-label="uiText('tasksEditTagValue1', recordTitle(tag, 'name'))"
              @click="edit(tag)"
            />
            <UButton
              v-if="descriptor?.actions['delete']"
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-tabler-trash"
              :aria-label="uiText('tasksDeleteTagValue1', recordTitle(tag, 'name'))"
              @click="removing = tag"
            />
          </div>
        </li>
      </ul>
      <p
        v-else
        class="rounded-md border border-dashed border-border px-4 py-8 text-center text-sm text-muted"
      >
        {{ list.search.value ? uiText('tasksNoTagsFound') : uiText('tasksNoTagsYet') }}
      </p>
      <PaginationBar
        v-if="page.data.value.total > list.limit.value"
        :offset="list.offset.value"
        :limit="list.limit.value"
        :total="page.data.value.total"
        :busy="page.isFetching.value"
        @change="list.offset.value = $event"
      />
    </template>
    <UModal
      :open="!!dialog"
      :title="dialog?.record ? uiText('tasksEditTag') : uiText('tasksNewTag')"
      :dismissible="!busy"
      @update:open="!$event && (dialog = undefined)"
    >
      <template #body>
        <form class="grid gap-3" @submit.prevent="save">
          <UInput
            v-model="name"
            v-bind="validation.control('name')"
            required
            maxlength="120"
            autofocus
            :aria-label="uiText('label')"
            :placeholder="uiText('label')"
            :disabled="busy || !Object.hasOwn(writable, 'name')"
          />
          <div v-if="Object.hasOwn(writable, 'color')" class="flex items-center gap-2 text-sm">
            {{ uiText('color') }}
            <ColorPicker
              v-model="color"
              :aria-invalid="Boolean(validation.issues.color) || undefined"
              :class="{ 'ring ring-inset ring-error': validation.issues.color }"
              :disabled="busy"
            />
          </div>
          <UCheckbox
            v-if="Object.hasOwn(writable, 'isPrivate')"
            v-model="isPrivate"
            v-bind="validation.control('isPrivate')"
            :disabled="busy"
            :label="uiText('tasksPrivateTag')"
          />
          <div class="flex justify-end gap-2">
            <UButton color="neutral" variant="ghost" :disabled="busy" @click="dialog = undefined">{{
              uiText('cancel')
            }}</UButton>
            <UButton type="submit" :loading="busy" :disabled="!name.trim()">{{
              uiText('save')
            }}</UButton>
          </div>
        </form>
      </template>
    </UModal>
    <ConfirmDialog
      :open="!!removing"
      :title="uiText('tasksDeleteTag')"
      :confirm-label="uiText('delete')"
      :busy="busy"
      destructive
      @update:open="!$event && (removing = undefined)"
      @confirm="remove"
    />
  </div>
</template>
