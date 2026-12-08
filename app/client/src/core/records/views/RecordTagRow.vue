<script setup lang="ts">
import { useRelationFieldRules } from '@core/forms/field-rule-context';
import { computed, nextTick, ref, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UInputMenu from '@nuxt/ui/components/InputMenu.vue';
import { blocksCachedData } from '@core/http/errors';
import { responseCommitIds } from '@core/http/commit-receipts';
import { createCommandKey } from '@core/http/idempotency-key';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import { invalidateRecords } from '@core/query/invalidation';
import { useRelationPage } from '@core/relations/use-relation-page';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort, relationsPort } from '@core/runtime/ports';
import OptionPill from '@core/ui/OptionPill.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useRecordValidation, useInlineRecordValidation } from '@core/forms/record-validation';
import { useNotifications } from '@core/ui/use-notifications';
import type { RecordEnvelope } from '../contracts';
import { recordTitle } from '../record-title';
import { tagColor, tagObjectKey } from '../tags';
import { useObject } from '../use-record-queries';
import { useRecordActions } from '../use-record-actions';

const props = defineProps<{
  record?: RecordEnvelope;
  draftTags?: RecordEnvelope[];
  metadata: ObjectDescriptor;
  relation: RelationDescriptor;
  disabled: boolean;
}>();
const emit = defineEmits<{ 'update:draftTags': [tags: RecordEnvelope[]] }>();
const labels = useLabels();
const { state: rules } = useRelationFieldRules(props, () => props.relation.field);
const validation = useInlineRecordValidation(() => props.metadata.key);
const tagValidation = useRecordValidation(() => tagObjectKey);
const invalid = computed(() =>
  Boolean(tagValidation.issues.name || validation.issues[props.relation.field]),
);
const cache = useQueryClient();
const notices = useNotifications();
const records = requireInjection(recordsPort);
const relations = requireInjection(relationsPort);
const tag = useObject(tagObjectKey);
const actions = useRecordActions();
const open = ref(false);
const editing = ref(false);
const anchor = ref<HTMLElement>();
const busy = ref(false);
const input = ref('');
const pendingPill = ref<{ label: string; color?: string; removeId?: string }>();
const search = ref('');
const name = computed(() => input.value.trim());
async function showInput() {
  editing.value = true;
  open.value = true;
  await nextTick();
  anchor.value?.querySelector('input')?.focus();
}
function closeInput() {
  editing.value = false;
  open.value = false;
}
function closeEmptyInput(event: FocusEvent) {
  if (!(event.target instanceof HTMLInputElement) || name.value || busy.value) return;
  const target = event.relatedTarget;
  if (
    target instanceof Element &&
    (anchor.value?.contains(target) || target.closest('[role="listbox"]'))
  )
    return;
  closeInput();
}
const address = computed(() => ({
  descriptor: props.relation,
  anchor: { objectKey: props.metadata.key, recordId: props.record?.id ?? '' },
}));
const writable = computed(
  () =>
    !props.disabled &&
    rules.value?.editable !== false &&
    (props.record
      ? props.metadata.actions['update'] === true &&
        props.metadata.actions['relate'] === true &&
        props.metadata.fields.some(
          (field) => field.key === props.relation.field && field.uiEditable && field.inlineEditable,
        )
      : props.metadata.actions.create === true &&
        Object.hasOwn(props.metadata.valuesSchemas.create.properties, props.relation.field)),
);
const linked = useRelationPage(
  () => address.value,
  undefined,
  () => !!props.record && !props.record.relationPreviews?.[props.relation.field]?.complete,
);
const selected = computed(() => {
  if (!props.record) return props.draftTags ?? [];
  if (blocksCachedData(linked.error.value)) return [];
  return props.record.relationPreviews?.[props.relation.field]?.complete
    ? (props.record.relationPreviews[props.relation.field]?.items ?? [])
    : (linked.data.value?.items ??
        props.record.relationPreviews?.[props.relation.field]?.items ??
        []);
});
watch(name, (text, _, cleanup) => {
  const timer = setTimeout(() => (search.value = text), 140);
  cleanup(() => clearTimeout(timer));
});
const candidates = useQuery({
  queryKey: computed(() => [
    'records',
    'candidates',
    address.value,
    tagObjectKey,
    search.value,
    props.record ? undefined : selected.value.map((tag) => tag.id),
  ]),
  enabled: computed(
    () => editing.value && writable.value && tag.data.value?.actions['read'] === true,
  ),
  queryFn: ({ signal }) =>
    !props.record
      ? relations.draftCandidates(
          props.metadata.key,
          props.relation.field,
          tagObjectKey,
          { limit: 30, offset: 0, search: search.value, sortField: 'name' },
          signal,
          selected.value.map(({ id }) => ({ objectKey: tagObjectKey, recordId: id })),
        )
      : relations.candidates(
          {
            ...address.value,
            relatedObject: tagObjectKey,
            query: { limit: 30, offset: 0, search: search.value, sortField: 'name' },
          },
          signal,
        ),
});
const matching = computed(() =>
  blocksCachedData(candidates.error.value) ? [] : (candidates.data.value?.items ?? []),
);
const exact = computed(() =>
  [...selected.value, ...matching.value].find(
    (item) => recordTitle(item, 'name').toLocaleLowerCase() === name.value.toLocaleLowerCase(),
  ),
);
const canCreate = computed(() => {
  const model = tag.data.value;
  return (
    writable.value &&
    !blocksCachedData(tag.error.value) &&
    model?.actions['create'] === true &&
    Object.hasOwn(model.valuesSchemas.create.properties, 'name') &&
    !!name.value &&
    !exact.value
  );
});
const options = computed(() =>
  (search.value === name.value ? matching.value : [])
    .filter((item) => !selected.value.some((link) => link.id === item.id))
    .map((item) => ({
      id: item.id,
      label: recordTitle(item, 'name'),
      color: tagColor(item),
      disabled: item.referenceReadable === false,
    })),
);
function choose(id?: string) {
  const item = matching.value.find((candidate) => candidate.id === id);
  if (item) void select(item);
}
let creation: { name: string; key: string } | undefined;

function changeLink(item: RecordEnvelope, add: boolean) {
  const record = props.record;
  if (!record) {
    emit(
      'update:draftTags',
      add ? [...selected.value, item] : selected.value.filter((tag) => tag.id !== item.id),
    );
    return true;
  }
  const id = item.id;
  return actions.updateQueued(
    () => props.record ?? record,
    { [props.relation.field]: { add: add ? [id] : [], remove: add ? [] : [id] } },
    props.metadata.modelRevision,
    () => writable.value,
    undefined,
    { errorMode: 'throw' },
  );
}
async function select(item?: RecordEnvelope, add = true) {
  if (busy.value || !writable.value || item?.referenceReadable === false) return;
  if (!add && rules.value?.required && selected.value.length === 1) return;
  const recordId = props.record?.id;
  const model = tag.data.value;
  if (!item && (!canCreate.value || !model)) return;
  busy.value = true;
  const submittedName = name.value;
  pendingPill.value = {
    label: item ? recordTitle(item, 'name') : submittedName,
    color: item ? (tagColor(item) ?? undefined) : undefined,
    removeId: add ? undefined : item?.id,
  };
  tagValidation.clear();
  validation.clear(props.relation.field);
  const creatingTag = !item;
  try {
    if (!item && model) {
      if (creation?.name !== name.value) creation = { name: name.value, key: createCommandKey() };
      item = await records.create(
        tagObjectKey,
        model.modelRevision,
        { name: creation.name },
        creation.key,
      );
      void invalidateRecords(
        cache,
        { [tagObjectKey]: [item.id] },
        undefined,
        new Set(),
        responseCommitIds(item),
      ).catch((error) => notices.error(error));
    }
    if (item && recordId === props.record?.id && (await changeLink(item, add)) && add) {
      input.value = '';
      search.value = '';
      closeInput();
      creation = undefined;
    }
  } catch (error) {
    const owner = creatingTag && !item ? tagValidation : validation;
    if (!owner.report(error)) notices.error(error);
    else if (add) editing.value = true;
  } finally {
    pendingPill.value = undefined;
    busy.value = false;
  }
}
async function submit() {
  const text = name.value;
  if (!text || busy.value) return;
  if (search.value !== text) {
    search.value = text;
    await nextTick();
  }
  if (!candidates.isSuccess.value || candidates.isFetching.value) {
    pendingPill.value = { label: text };
    const lookup = await candidates.refetch({ cancelRefetch: false });
    if (pendingPill.value?.label === text) pendingPill.value = undefined;
    if (lookup.error) {
      notices.error(lookup.error);
      return;
    }
  }
  if (!editing.value || name.value !== text) return;
  const match = exact.value;
  if (match && selected.value.some((item) => item.id === match.id)) return;
  if (match || canCreate.value) await select(match);
}
function submitInput(event: KeyboardEvent) {
  if (event.isComposing || !name.value) return;
  event.preventDefault();
  event.stopPropagation();
  void submit();
}
</script>

<template>
  <div v-if="rules?.visible !== false" class="pill-list min-w-0">
    <OptionPill
      v-for="item in selected.filter((tag) => tag.id !== pendingPill?.removeId)"
      :key="item.id"
      class="min-w-0"
      :label="recordTitle(item, 'name')"
      :color="tagColor(item)"
      :remove-label="
        writable && item.referenceReadable !== false && (!rules?.required || selected.length > 1)
          ? labels.t('taskRemoveTag') + ' ' + recordTitle(item, 'name')
          : undefined
      "
      :remove-disabled="busy"
      @remove="select(item, false)"
    />
    <OptionPill
      v-if="
        pendingPill &&
        !pendingPill.removeId &&
        !selected.some((tag) => recordTitle(tag, 'name') === pendingPill?.label)
      "
      :label="pendingPill.label"
      :color="pendingPill.color"
    />
    <div v-if="writable" ref="anchor" class="inline-flex min-w-0" @focusout="closeEmptyInput">
      <UInputMenu
        v-if="editing"
        v-model:open="open"
        v-model:search-term="input"
        value-key="id"
        :items="options"
        :reset-search-term-on-blur="false"
        :reset-search-term-on-select="false"
        :open-on-focus="true"
        :ignore-filter="true"
        :disabled="busy"
        :placeholder="labels.t('taskTagInput')"
        :aria-label="labels.t('taskTagInput')"
        :aria-invalid="invalid || undefined"
        :color="invalid ? 'error' : undefined"
        :highlight="invalid"
        :ui="{
          base: invalid
            ? 'h-5 rounded-full px-2 py-0'
            : 'h-5 rounded-full px-2 py-0 ring-primary/50 focus-visible:outline-0 focus-visible:ring-primary/50',
          trailing: 'hidden',
          content: 'min-w-40 max-w-[var(--reka-popper-available-width)]',
        }"
        size="xs"
        class="w-28 max-w-full"
        @update:model-value="choose"
        @keydown.enter.capture="submitInput"
        @keydown.esc="closeInput"
      >
        <template #empty>
          <ErrorState
            v-if="candidates.error.value"
            :error="candidates.error.value"
            @retry="candidates.refetch()"
          />
        </template>
        <template #item-label="{ item }">
          <OptionPill class="max-w-full" :label="item.label" :color="item.color" />
        </template>
      </UInputMenu>
      <UButton
        v-else
        icon="i-tabler-plus"
        size="xs"
        :color="invalid ? 'error' : 'primary'"
        :aria-invalid="invalid || undefined"
        variant="outline"
        class="h-5 min-w-7 justify-center rounded-full px-1.5 py-0"
        :aria-label="labels.t('taskAddTag')"
        @click="showInput"
      />
    </div>
  </div>
</template>
