<script setup lang="ts">
import FieldControl from '@core/fields/FieldControl.vue';
import FieldTheme from '@core/fields/FieldTheme.vue';
import { computed, inject, nextTick, ref, shallowRef, useId, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { focusFieldControl } from '@core/ui/focus-field-control';
import InlineEditActions from '@core/ui/InlineEditActions.vue';
import FieldEditingNotice from '@core/fields/FieldEditingNotice.vue';
import { fieldEditingPort } from '@core/fields/field-editing';
import { fieldAddressKey } from '@core/fields/field-highlight';
import { inlineDraftContext } from '@core/forms/inline-draft-context';
import { inputEntry, type ControlDraft } from '@core/forms/record-draft';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { useCreationTitle, untitledTitle } from '../use-creation-title';
import type { RecordValues } from '../contracts';
import type { InlineFieldEditorProps } from '../inline-field-editor-props';
import InlineFieldSession from './InlineFieldSession.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { useInlineRecordValidation, recordValidationContext } from '@core/forms/record-validation';
import { provide } from 'vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';

const props = defineProps<InlineFieldEditorProps>();
defineOptions({ inheritAttrs: false });
const emit = defineEmits<{
  save: [
    values: RecordValues,
    saved: (accepted?: RecordValues) => void,
    finished?: (error?: unknown) => void,
  ];
  cancel: [];
  settled: [];
  status: [value: 'saving' | 'saved' | undefined];
}>();
const root = ref<HTMLFormElement>();
const session = shallowRef<InstanceType<typeof InlineFieldSession>>();
const initialFocus = shallowRef<FocusEvent>();
const draft = inject(inlineDraftContext, undefined);
const service = inject(fieldEditingPort, undefined);
const requested = ref(!props.quiet || Boolean(draft?.get?.(props.field.key)));
const active = computed(
  () => requested.value || !props.quiet || Boolean(draft?.get?.(props.field.key)),
);
const runtime = requireInjection(fieldsPort);
const labels = useLabels();
const validation = useInlineRecordValidation(() => props.objectKey);
provide(recordValidationContext, validation);
const entry = computed(
  () =>
    session.value?.entry ??
    inputEntry(props.field, props.value, runtime, labels.timeZone.value, labels.locale.value),
);
const focused = computed(() => session.value?.focused ?? Boolean(initialFocus.value));
const touched = computed(() => session.value?.touched ?? false);
const incompatible = computed(() => session.value?.incompatible ?? false);
// Cancellation must remain observable after a quiet session disappears.
const cancelledGeneration = ref(0);
const resetKey = computed(() => cancelledGeneration.value + (session.value?.resetKey ?? 0));
const error = computed(() => validation.issues[props.field.key] || session.value?.error || '');
const itemError = computed(() =>
  Boolean(
    entry.value.controls?.invalid &&
    (entry.value.controls.rows || entry.value.controls.addition !== undefined),
  ),
);
const errorId = useId();
const errorMessage = computed(
  () =>
    (incompatible.value ? labels.t('draftFieldChanged') : undefined) ||
    (error.value ? publicErrorDescription(error.value) : ''),
);
const passiveState = computed(
  () =>
    props.record &&
    service?.states.get(
      fieldAddressKey({
        objectKey: props.objectKey,
        recordId: props.record.id,
        fieldKey: props.field.key,
      }),
    ),
);
const participant = computed(() => session.value?.editing.participant.value);
const editingState = computed(() => session.value?.editing.state.value ?? passiveState.value);
const editingMessage = computed(() => session.value?.editing.message.value ?? '');
const autosaving = computed(() => session.value?.autosaving);
// The automatic session remains mounted to own in-flight saves and retries.
// A settled, blurred control can still return to its link/read presentation.
const dormant = computed(
  () =>
    props.quiet &&
    !focused.value &&
    !touched.value &&
    !error.value &&
    !incompatible.value &&
    !['pending', 'saving'].includes(autosaving.value?.status.value ?? ''),
);
const saveIndicator = ref<'saving' | 'saved'>();
watch(saveIndicator, (value) => emit('status', value));
watch(
  () => autosaving.value?.status.value,
  (status, previous, cleanup) => {
    if (status === 'saving') saveIndicator.value = 'saving';
    else if (status === 'saved' && previous === 'saving') {
      saveIndicator.value = 'saved';
      const timer = setTimeout(() => (saveIndicator.value = undefined), 1200);
      cleanup(() => clearTimeout(timer));
    } else saveIndicator.value = undefined;
  },
  { flush: 'sync' },
);
const titleNumber =
  props.record && props.metadata?.titleField === props.field.key
    ? useCreationTitle(
        () => props.metadata,
        () => !props.readOnly,
        () => props.record?.id,
      )
    : undefined;
const placeholder = computed(() => untitledTitle(titleNumber?.data.value));

async function activate() {
  if (props.readOnly) return;
  if (session.value) return session.value;
  requested.value = true;
  await nextTick();
  return session.value;
}
function focusin(event: FocusEvent) {
  if (
    props.readOnly ||
    props.busy ||
    !(event.target instanceof Element) ||
    event.target.closest('[data-copy-value], a[href]')
  )
    return;
  if (session.value) session.value.focusin(event);
  else {
    initialFocus.value = event;
    requested.value = true;
  }
}
function focusout(event: FocusEvent) {
  void session.value?.focusout(event);
}
function change(value: string | boolean) {
  if (props.readOnly || (!props.automatic && props.busy)) return;
  if (session.value) session.value.change(value);
  else void activate().then((current) => current?.change(value));
}
function pending(value?: ControlDraft) {
  if (session.value) session.value.pending(value);
  else void activate().then((current) => current?.pending(value));
}
function keydown(event: KeyboardEvent) {
  session.value?.keydown(event);
}
function captureKeydown(event: KeyboardEvent) {
  session.value?.captureKeydown(event);
}
function save() {
  session.value?.save();
}
function confirm() {
  session.value?.confirm();
}
function cancel() {
  session.value?.cancel();
}
function settled() {
  if (props.quiet && !props.automatic && !draft?.get?.(props.field.key)) {
    initialFocus.value = undefined;
    requested.value = false;
    emit('settled');
  }
}
function cancelled() {
  cancelledGeneration.value++;
  settled();
  emit('cancel');
}
function focus() {
  void activate().then((current) => current?.focus());
}
function activateControl() {
  void activate().then((current) => current?.beginInteraction());
}
async function flushAutosave() {
  const state = autosaving.value;
  if (props.automatic && state && ['pending', 'saving'].includes(state.status.value))
    await state.flush();
}
defineExpose({ focus, flushAutosave });
watch(
  () => props.automatic,
  (automatic, _, onCleanup) => {
    if (automatic && draft?.registerAutosave) onCleanup(draft.registerAutosave(flushAutosave));
  },
  { immediate: true },
);
</script>
<template>
  <form
    v-bind="$attrs"
    ref="root"
    :id="formId"
    class="inline-field-editor relative"
    novalidate
    :data-focused="focused"
    :data-dirty="touched"
    :data-edit-session="active || undefined"
    @focusin="focusin"
    @focusout="focusout"
    @submit.prevent="save"
    @keydown="keydown"
    @keydown.capture="captureKeydown"
  >
    <FieldTheme :size="size ?? 'sm'">
      <InlineFieldSession
        v-if="active"
        ref="session"
        v-bind="props"
        :element="root"
        :initial-focus="initialFocus"
        @save="(values, saved, finished) => emit('save', values, saved, finished)"
        @cancel="cancelled"
        @settled="settled"
      />
      <div
        class="inline-field-editor__row"
        :class="{ 'inline-field-editor__row--full': externalActions }"
      >
        <div
          class="record-control"
          :data-field-type="field.resultType"
          @click="!readOnly && focusFieldControl($event)"
        >
          <FieldErrorTooltip
            interactive
            :error="(error || incompatible) && !itemError ? errorMessage : undefined"
            :error-id="errorId"
          >
            <FieldControl
              v-if="!incompatible"
              :editor="control?.component"
              v-bind="control?.props"
              class="min-w-0 flex-1"
              :field="field"
              :size="size ?? 'sm'"
              :id="formId ? `${formId}-input` : undefined"
              :label="labels.field(objectKey, field.key)"
              :quiet="quiet"
              :invalid="Boolean(error) && !itemError"
              :described-by="error && !itemError ? errorId : undefined"
              :dormant="dormant"
              :hide-value-link="
                touched || Boolean(automatic && focused) || autosaving?.saving.value
              "
              :heading="heading"
              :placeholder="placeholder"
              :all-day="allDay"
              :variant="
                readOnly ? 'none' : quiet ? (focused || error ? 'outline' : 'ghost') : undefined
              "
              :reset-key="resetKey"
              :input="entry.input"
              :disabled="readOnly || (!automatic && busy)"
              :object-key="objectKey"
              :record-id="record?.id"
              :record-version="record?.version"
              :model-revision="modelRevision"
              :control-draft="entry.controls"
              @change="change"
              @pending="pending"
              @activate="activateControl"
              @commit="confirm"
              ><template #trailing><slot name="trailing" :focused="focused" /></template
            ></FieldControl>
            <div v-else>
              <pre
                class="whitespace-pre-wrap"
                data-field-error-anchor
                tabindex="0"
                aria-invalid="true"
                :aria-describedby="errorId"
                >{{ entry.input }}</pre>
            </div>
            <template #actions>
              <UButton
                v-if="error && (automatic || error instanceof Error)"
                type="button"
                color="neutral"
                variant="link"
                size="xs"
                class="justify-self-start p-0 text-white underline hover:text-white"
                :disabled="busy || autosaving?.saving.value"
                data-retry-field
                @click="save"
                >{{ labels.t('retry') }}</UButton
              >
            </template>
          </FieldErrorTooltip>
        </div>
        <slot name="after-control" :input="entry.input" />
        <FieldEditingNotice
          :participant="participant"
          :state="editingState"
          :message="editingMessage"
          :field="field"
          @accept="cancel"
        />
        <InlineEditActions
          v-if="!quiet && !automatic && !externalActions"
          :busy="busy"
          submit
          @cancel="cancel"
        />
      </div>
      <div
        v-if="automatic && saveIndicator && !externalActions"
        class="pointer-events-none absolute end-0 top-0 z-10 flex rounded-full bg-default p-1 text-xs text-muted"
        role="status"
        aria-live="polite"
      >
        <AppIcon
          :size="14"
          :name="saveIndicator === 'saving' ? 'loader-circle' : 'check'"
          :class="saveIndicator === 'saving' ? 'animate-spin' : 'text-success'"
          aria-hidden="true"
        />
        <span class="sr-only">{{ labels.t(saveIndicator) }}</span>
      </div>
    </FieldTheme>
  </form>
</template>
