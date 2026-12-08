<script setup lang="ts">
import type { InlineFieldEditorProps } from '../inline-field-editor-props';
import { computed, inject, onBeforeUnmount, ref, toRaw, watch, nextTick } from 'vue';
import { inlineDraftContext } from '@core/forms/inline-draft-context';
import { useFieldEditing } from '@core/fields/use-field-editing';
import { fieldAddressKey } from '@core/fields/field-highlight';
import type { RecordValues } from '../contracts';
import type { ControlDraft, DraftEntry } from '@core/forms/record-draft';
import { inputEntry, draftValue, draftFieldType } from '@core/forms/record-draft';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { sameValue } from '../value-equality';
import { FieldInputError } from '@core/fields/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { useInlineRecordValidation } from '@core/forms/record-validation';
import { useInlineAutosave } from '@core/forms/use-inline-autosave';

const props = defineProps<
  InlineFieldEditorProps & { element?: HTMLFormElement; initialFocus?: FocusEvent }
>();
const emit = defineEmits<{
  save: [
    values: RecordValues,
    saved: (accepted?: RecordValues) => void,
    finished?: (error?: unknown) => void,
  ];
  cancel: [];
  settled: [];
}>();
const runtime = requireInjection(fieldsPort);
const labels = useLabels();
const validation = useInlineRecordValidation(() => props.objectKey);
const draft = inject(inlineDraftContext, undefined);
const restored = draft?.get?.(props.field.key);
const entry = ref<DraftEntry>(
  restored?.entry ?? {
    ...inputEntry(props.field, props.value, runtime, labels.timeZone.value, labels.locale.value),
    sourceType: draftFieldType(props.field),
  },
);
const original = ref(structuredClone(toRaw(restored ? restored.original : props.value)));
const incompatible = computed(
  () =>
    entry.value.sourceType !== undefined && entry.value.sourceType !== draftFieldType(props.field),
);
const current = computed(() => {
  try {
    return draftValue(
      props.field,
      entry.value,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
    );
  } catch {
    return undefined;
  }
});
const error = ref<unknown>('');
const touched = ref(Boolean(restored));
const root = computed(() => props.element);
const focused = ref(false);
const resetKey = ref(0);
let attempted: RecordValues | undefined;
let pendingAttempt = false;
let inputRevision = 0;
const editing = useFieldEditing(
  () =>
    props.record && !props.readOnly
      ? {
          objectKey: props.objectKey,
          recordId: props.record.id,
          fieldKey: props.field.key,
        }
      : undefined,
  () => cancel(),
);
function reset() {
  attempted = undefined;
  pendingAttempt = false;
  original.value = structuredClone(toRaw(props.value));
  entry.value = {
    ...inputEntry(props.field, props.value, runtime, labels.timeZone.value, labels.locale.value),
    sourceType: draftFieldType(props.field),
  };
  touched.value = false;
  error.value = '';
  resetKey.value++;
}
function reject(reason: unknown) {
  if (reason instanceof FieldInputError) {
    validation.show([{ field: props.field.key, text: labels.t(reason.key) }], props.field.key);
    error.value = '';
  } else error.value = validation.report(reason, props.field.key) ? '' : reason;
}
function focus() {
  if (props.readOnly || props.busy) return;
  const control = root.value?.querySelector<HTMLElement>(
    'input:not([disabled]),textarea:not([disabled]),[role="combobox"],[contenteditable="true"]',
  );
  focused.value = true;
  control?.focus();
}
function blur() {
  focused.value = false;
  const control = document.activeElement;
  if (control instanceof HTMLElement && root.value?.contains(control)) control.blur();
}
let explicitlyConfirmed = false;
async function focusout(event?: FocusEvent) {
  const target = event?.relatedTarget;
  await nextTick();
  if (explicitlyConfirmed) return;
  if (
    (target instanceof Node && root.value?.contains(target)) ||
    root.value?.contains(document.activeElement)
  )
    return;
  // Library menus and calendars are portalled outside the field, but still own its focus.
  const current = document.activeElement;
  if (
    props.record &&
    current instanceof Element &&
    current.closest('[data-field-editing-owner]')?.getAttribute('data-field-editing-owner') ===
      fieldAddressKey({
        objectKey: props.objectKey,
        recordId: props.record.id,
        fieldKey: props.field.key,
      })
  )
    return;
  if (
    root.value?.querySelector(
      '[aria-expanded="true"]:not(.field-editing-anchor,.field-error-anchor,[data-inline-disclosure]),[data-field-overlay-active="true"]',
    )
  )
    return;
  // Editors such as image cropping temporarily hold an invalid draft while
  // focus moves into their modal. Do not autosave until the editor resolves it.
  focused.value = false;
  if (entry.value.controls?.invalid) return;
  if (!props.readOnly) save();
}
let focusObserver: MutationObserver | undefined;
watch(
  root,
  (element) => {
    focusObserver?.disconnect();
    if (!element) return;
    focusObserver = new MutationObserver(() => {
      if (focused.value) void focusout();
    });
    focusObserver.observe(element, {
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded', 'data-field-overlay-active'],
    });
  },
  { immediate: true },
);
onBeforeUnmount(() => focusObserver?.disconnect());
function focusin(event: FocusEvent) {
  explicitlyConfirmed = false;
  if (
    !props.readOnly &&
    event.target instanceof Element &&
    event.target.closest('input,textarea,button:not([data-copy-value]),[contenteditable="true"]')
  ) {
    focused.value = true;
    editing.begin();
  }
}

const autosaving = useInlineAutosave(async () => {
  if (!props.autosave || props.readOnly || incompatible.value) return false;
  const revision = inputRevision;
  try {
    const value = draftValue(
      props.field,
      entry.value,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
    );
    if (sameValue(value, props.value)) {
      validation.accepted(props.field.key);
      original.value = structuredClone(toRaw(props.value));
      draft?.clear(props.field.key);
      error.value = '';
      touched.value = false;
      return true;
    }
    editing.begin();
    const participant = editing.participant.value;
    const saved = await props.autosave({ [props.field.key]: value }, original.value);
    if (!saved) {
      error.value = labels.t('inlineSaveFailed');
      return false;
    }
    // RecordEditGate.finish consumes this registration on a successful PATCH.
    if (participant && editing.participant.value === participant) editing.end();
    validation.accepted(props.field.key);
    original.value = structuredClone(toRaw(saved.values[props.field.key]));
    registerDraft();
    error.value = '';
    if (revision === inputRevision && sameValue(current.value, original.value))
      touched.value = false;
    return true;
  } catch (reason) {
    if (revision === inputRevision) reject(reason);
    return false;
  }
});
watch(
  () => props.busy || (props.automatic && autosaving.saving.value),
  (value) => draft?.setBusy?.(props.field.key, Boolean(value)),
  { immediate: true, flush: 'sync' },
);
watch(
  () => props.busy,
  (busy, previous) => {
    if (previous && !busy) pendingAttempt = false;
  },
);
watch(
  () => editing.participant.value?.error,
  (error) => {
    if (error) pendingAttempt = false;
  },
);
onBeforeUnmount(() => {
  draft?.setBusy?.(props.field.key, false);
});

function change(input: string | boolean) {
  if (props.readOnly || (!props.automatic && props.busy)) return;
  validation.clear(props.field.key);
  const changedInput = input !== entry.value.input || entry.value.controls !== undefined;
  inputRevision++;
  editing.begin();
  attempted = undefined;
  touched.value = true;
  entry.value = { input, state: 'value', sourceType: entry.value.sourceType };
  // A corrected value starts a new save intent. Repeated events for a failed
  // value keep the error visible and require the explicit retry action.
  if (props.automatic && changedInput && autosaving.status.value === 'error')
    autosaving.discardPending();
  if (!props.automatic || autosaving.status.value !== 'error') error.value = '';
  registerDraft();
  if (props.automatic) autosaving.changed();
  if (['boolean', 'enum', 'multi_enum', 'image', 'attachments'].includes(props.field.type))
    void nextTick(save);
}
function pending(controls?: ControlDraft) {
  if (props.readOnly || (!props.automatic && props.busy)) return;
  validation.clear(props.field.key);
  inputRevision++;
  editing.begin();
  attempted = undefined;
  touched.value = true;
  entry.value = { ...entry.value, controls };
  if (!props.automatic || autosaving.status.value !== 'error') error.value = '';
  registerDraft();
}
function keydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || props.busy) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }
  if (event.key !== 'Enter') return;
  const target = event.target;
  if (
    target instanceof Element &&
    target.closest('textarea,[contenteditable="true"]') &&
    !props.heading &&
    (!props.quiet || props.automatic || event.shiftKey) &&
    !event.ctrlKey &&
    !event.metaKey
  )
    return;
  if (target instanceof Element && target.closest('button,a')) return;
  event.preventDefault();
  event.stopPropagation();
  save(true);
}
function captureKeydown(event: KeyboardEvent) {
  if (!props.quiet || !(event.target instanceof Element)) return;
  if (
    event.target.closest('[contenteditable="true"]') &&
    (event.target.closest('[aria-autocomplete="list"][aria-controls]') ||
      document.querySelector('[role="listbox"][data-state="open"]'))
  )
    return;
  if (event.key === 'Escape' && event.target.closest('[contenteditable="true"]')) keydown(event);
  if (event.key === 'Enter' && event.target.closest('textarea,[contenteditable="true"]'))
    keydown(event);
  if (
    event.key === 'Escape' &&
    event.target.closest('[role="combobox"][data-state="closed"]') &&
    !event.target.closest('[data-clear-value]')
  )
    keydown(event);
}
function registerDraft() {
  try {
    const value = draftValue(
      props.field,
      entry.value,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
    );
    if (
      !pendingAttempt &&
      sameValue(value, original.value) &&
      draft?.groupChanges?.(props.field.key) === undefined
    )
      draft?.clear(props.field.key);
    else draft?.change(props.field.key, value, true, { ...entry.value }, original.value);
  } catch {
    draft?.change(props.field.key, undefined, false, { ...entry.value }, original.value);
  }
}
watch(
  () => draft?.get?.(props.field.key),
  (shared) => {
    if (shared) original.value = structuredClone(toRaw(shared.original));
    if (shared?.entry && !sameValue(shared.entry, entry.value)) {
      inputRevision++;
      entry.value = { ...shared.entry };
      touched.value = true;
      if (!props.automatic || autosaving.status.value !== 'error') error.value = '';
    } else if (!shared && touched.value && !props.automatic) reset();
  },
  { flush: 'sync' },
);
watch([() => props.value, autosaving.saving], ([value]) => {
  if (props.quiet && !pendingAttempt && (!touched.value || sameValue(current.value, value))) {
    reset();
    return;
  }
  if (!props.automatic || autosaving.saving.value || !sameValue(current.value, original.value))
    return;
  original.value = structuredClone(toRaw(value));
  entry.value = {
    ...inputEntry(props.field, value, runtime, labels.timeZone.value, labels.locale.value),
    sourceType: draftFieldType(props.field),
  };
});

function save(explicit = false) {
  if (props.automatic) {
    if (!props.readOnly && (explicit || autosaving.status.value !== 'error')) {
      const revision = inputRevision;
      void autosaving.flush().then((saved) => {
        if (saved && explicit && props.quiet && revision === inputRevision) {
          blur();
          emit('settled');
        }
      });
    }
    return;
  }
  try {
    if (props.busy || props.readOnly) return;
    const group = draft?.groupChanges?.(props.field.key);
    if (group === null) throw new FieldInputError('invalidValue');
    if (!touched.value && !group) {
      cancel();
      return;
    }
    const value = draftValue(
      props.field,
      entry.value,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
    );
    if (sameValue(value, props.value) && !group) {
      if (pendingAttempt) return;
      cancel();
      return;
    }
    const values = group ?? { [props.field.key]: value };
    // Enum change and portal focusout can reach this owner before field.begin
    // is acknowledged and the record writer publishes busy. One unchanged
    // intent must not become several queued commands or retry after cancellation.
    if (attempted && sameValue(attempted, values) && (pendingAttempt || !explicit)) return;
    const attempt = structuredClone(toRaw(values));
    const revision = inputRevision;
    const confirmDraft = draft?.captureSave?.(Object.keys(values));
    attempted = attempt;
    pendingAttempt = true;
    emit(
      'save',
      values,
      (accepted = attempt) => {
        const unchanged = confirmDraft?.(accepted) ?? true;
        original.value = structuredClone(toRaw(accepted[props.field.key]));
        if (inputRevision !== revision || !unchanged) {
          if (!confirmDraft) registerDraft();
          return;
        }
        editing.end();
        validation.accepted(props.field.key);
        draft?.clear(props.field.key);
        reset();
        blur();
        emit('settled');
      },
      (reason) => {
        if (attempted !== attempt) return;
        pendingAttempt = false;
        if (reason !== undefined && inputRevision === revision) reject(reason);
      },
    );
  } catch (reason) {
    reject(reason);
  }
}
function cancel() {
  validation.accepted(props.field.key);
  inputRevision++;
  autosaving.discardPending();
  editing.end();
  draft?.clear(props.field.key);
  reset();
  blur();
  emit('cancel');
}

function beginInteraction() {
  focused.value = true;
  editing.begin();
}
function confirm() {
  explicitlyConfirmed = true;
  focused.value = false;
  save(true);
}
if (props.initialFocus) focusin(props.initialFocus);
defineExpose({
  entry,
  focused,
  touched,
  incompatible,
  resetKey,
  error,
  editing,
  autosaving,
  focus,
  focusin,
  focusout,
  keydown,
  captureKeydown,
  change,
  pending,
  save: () => save(true),
  cancel,
  beginInteraction,
  confirm,
});
</script>
<template><slot /></template>
