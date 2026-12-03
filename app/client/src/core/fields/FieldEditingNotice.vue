<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, ref, watch } from 'vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { fieldEditingPort, type FieldSnapshot, type Participation } from './field-editing';
import { fieldAddressKey } from './field-highlight';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();
const props = defineProps<{
  participant?: Participation;
  state?: FieldSnapshot;
  message?: string;
  field?: FieldDescriptor;
}>();
const emit = defineEmits<{ accept: [value: unknown] }>();
const service = inject(fieldEditingPort, undefined);
const busy = ref(false);
const error = ref<unknown>('');
const others = computed(() => {
  const token = props.participant?.token;
  // Presence can still describe our ended participation while end/begin is in
  // flight. Compare editors only in a snapshot containing our current token.
  if (!token || !props.state?.editors.some((row) => row.token === token)) return [];
  return props.state.editors.filter((row) => row.token !== token);
});
watch(
  () => props.participant?.token,
  () => {
    error.value = '';
    busy.value = false;
  },
  { flush: 'sync' },
);
watch(
  () => others.value.length,
  (count) => {
    if (!count) error.value = '';
  },
  { flush: 'sync' },
);
const first = computed(
  () =>
    props.state?.editors.slice().sort((a, b) => a.ordinal - b.ordinal)[0]?.token ===
    props.participant?.token,
);
const open = computed(() =>
  Boolean(props.participant?.remote || (others.value.length && first.value)),
);
const coordinationMessage = computed(() => {
  if (props.participant?.remote)
    return translateUi('fieldsFieldChangedValue1', props.participant.remote.label);
  return others.value.length
    ? translateUi('fieldsValue1IsEditingThisField', others.value.map((row) => row.label).join(', '))
    : '';
});
const remoteRelationCount = computed(() => {
  const value = props.participant?.remote?.value;
  return props.field?.type === 'relation_many' && Array.isArray(value) ? value.length : undefined;
});
// Keep coordination reactive, but allocate the popover only when there is a
// notice to display. Retain it afterwards so closing transitions are unchanged.
const activated = ref(false);
watch(
  open,
  (value) => {
    if (value) activated.value = true;
  },
  { immediate: true, flush: 'sync' },
);
function preventFocus(event: Event) {
  event.preventDefault();
}
async function priority() {
  if (!props.participant || busy.value) return;
  const participant = props.participant;
  const token = participant.token;
  busy.value = true;
  error.value = '';
  try {
    await service?.priority(participant);
  } catch (reason) {
    if (props.participant === participant && participant.token === token && others.value.length)
      error.value = reason;
  } finally {
    if (props.participant === participant && participant.token === token) busy.value = false;
  }
}
function accept() {
  const participant = props.participant;
  const remote = participant?.remote;
  if (!remote) return;
  service?.dismissRemote(participant!);
  emit('accept', remote.value);
}
function keep() {
  if (props.participant) service?.dismissRemote(props.participant);
}
</script>
<template>
  <ErrorState
    v-if="message || participant?.error || error || coordinationMessage"
    :error="message || participant?.error || error || coordinationMessage"
  />
  <UPopover
    v-if="activated"
    :open="open"
    :content="{
      side: 'top',
      align: 'start',
      sideOffset: 4,
      onOpenAutoFocus: preventFocus,
      onCloseAutoFocus: preventFocus,
    }"
    :ui="{ content: 'p-3 max-w-sm text-sm' }"
  >
    <span class="field-editing-anchor" aria-hidden="true" />
    <template #content>
      <div
        role="status"
        aria-live="polite"
        data-field-editing-notice
        :data-field-editing-owner="participant && fieldAddressKey(participant.address)"
        @pointerdown.prevent
        @mousedown.prevent
      >
        <template v-if="participant?.remote">
          <div class="flex items-start gap-1">
            <span class="shrink-0">{{ uiText('fieldsNewValue') }}</span>
            <slot name="value" :value="participant.remote.value">
              <span v-if="remoteRelationCount !== undefined"
                >{{ uiText('fieldsRelations') }} {{ remoteRelationCount }}</span
              >
              <PreviewFieldValue
                v-else-if="field"
                :field="field"
                :value="participant.remote.value"
                :object-key="participant.remote.record.objectKey"
                :record-id="participant.remote.record.id"
              />
            </slot>
          </div>
          <div class="flex gap-3 mt-1">
            <UButton variant="link" size="xs" @click.stop="accept">{{
              uiText('fieldsAcceptChange')
            }}</UButton>
            <UButton variant="link" size="xs" @click.stop="keep">{{
              uiText('fieldsKeepMine')
            }}</UButton>
          </div>
        </template>
        <template v-else>
          <UButton v-if="first" variant="link" size="xs" :loading="busy" @click.stop="priority">{{
            uiText('fieldsContinueWithOnlyMyEdits')
          }}</UButton>
        </template>
      </div>
    </template>
  </UPopover>
  <span v-else class="field-editing-anchor" aria-hidden="true" />
</template>
<style>
.field-editing-anchor {
  position: absolute;
  left: 0;
  top: 0;
  width: 1px;
  height: 1px;
  pointer-events: none;
}
</style>
