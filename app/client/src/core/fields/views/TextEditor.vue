<script setup lang="ts">
import UInput from '@nuxt/ui/components/Input.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import type { ControlProps } from './control-props';
import { computed } from 'vue';
import TextSuggestions from './TextSuggestions.vue';
import { safeWebUrl } from '../handlers/url-handler';
import { safeEmailUrl } from '../contact-values';
const props = defineProps<ControlProps>();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const emit = defineEmits<{
  change: [value: string | boolean];
}>();
const suggestions = computed(
  () =>
    Boolean(props.field.config['optionSource']) ||
    (Array.isArray(props.field.config['options']) && props.field.config['options'].length > 0),
);
const email = computed(
  () => props.field.resultType === 'email' || props.field.config['inputType'] === 'email',
);
const link = computed(() =>
  props.quiet && props.dormant !== false && !props.invalid && !controls.isActive('input')
    ? email.value
      ? safeEmailUrl(props.input)
      : props.field.resultType === 'url'
        ? safeWebUrl(props.input)
        : undefined
    : undefined,
);
const invalidEmailCharacters = /[\s\p{Cc}\p{Cf}<>()\[\]\\,;:"]/u;
function beforeInput(event: InputEvent) {
  if (
    email.value &&
    event.data &&
    invalidEmailCharacters.test(event.data) &&
    event.inputType === 'insertText'
  )
    event.preventDefault();
}
function paste(event: ClipboardEvent) {
  if (!email.value || !(event.target instanceof HTMLInputElement)) return;
  const text = event.clipboardData?.getData('text').trim();
  if (text === undefined) return;
  // Do not turn two pasted words/addresses into a different mailbox by concatenating them.
  if (invalidEmailCharacters.test(text)) event.preventDefault();
}
</script>
<template>
  <TextSuggestions v-if="suggestions" v-bind="props" @change="emit('change', $event)"
    ><template #trailing><slot name="trailing" /></template
  ></TextSuggestions>
  <UInput
    v-else-if="!heading"
    size="md"
    :variant="invalid ? 'outline' : controls.variant('input')"
    :color="invalid ? 'error' : undefined"
    :id="id"
    :aria-label="label ?? field.key"
    :placeholder="controls.isActive('input') ? undefined : placeholder"
    :aria-required="field.required"
    :aria-invalid="invalid || undefined"
    :aria-describedby="describedBy"
    :model-value="String(input)"
    :ui="{ base: link ? 'text-transparent' : undefined }"
    :disabled="disabled"
    class="field-input-control"
    :data-quiet="quiet ? 'true' : undefined"
    :readonly="readOnly"
    :type="
      field.config['inputType'] === 'password'
        ? 'password'
        : email
          ? 'email'
          : field.type === 'url'
            ? 'url'
            : 'text'
    "
    :autocomplete="field.config['inputType'] === 'password' ? 'new-password' : undefined"
    @update:model-value="emit('change', String($event))"
    @beforeinput="beforeInput"
    @paste="paste"
    @focus="controls.focus('input')"
    @blur="controls.blur('input', $event)"
  >
    <a
      v-if="link"
      :href="link"
      :target="email ? undefined : '_blank'"
      :rel="email ? undefined : 'noopener noreferrer'"
      class="field-link truncate"
      @click.stop
      >{{ input }}</a
    >
    <template #trailing
      ><slot v-if="!controls.isActive('input')" name="trailing" />
      <ClearValueButton
        v-else
        data-control-action="input"
        :disabled="disabled"
        @blur="controls.blur('input', $event)"
        @clear="emit('change', '')"
      /> </template
  ></UInput>
  <div v-else class="record-heading-editor">
    <textarea
      :id="id"
      :aria-label="label ?? field.key"
      :placeholder="controls.isActive('input') ? undefined : placeholder"
      :aria-required="field.required"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      :value="String(input)"
      :disabled="disabled"
      rows="1"
      wrap="off"
      class="record-heading-input"
      @focus="controls.focus('input')"
      @blur="controls.blur('input', $event)"
      @input="emit('change', ($event.target as HTMLTextAreaElement).value.replace(/\n/g, ' '))"
      @keydown.enter="if (!$event.isComposing) $event.preventDefault();"
    />
    <span class="record-heading-editor__actions">
      <slot v-if="!controls.isActive('input')" name="trailing" />
    </span>
  </div>
</template>
