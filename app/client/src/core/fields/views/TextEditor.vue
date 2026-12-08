<script setup lang="ts">
import FieldSegments from '@core/ui/FieldSegments.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import type { ControlProps } from './control-props';
import { computed, ref } from 'vue';
import { useLabels } from '@core/i18n/use-labels';
import { fieldFocusClasses } from '../field-theme';
import TextSuggestions from './TextSuggestions.vue';
import { safeWebUrl } from '../handlers/url-handler';
import { safeEmailUrl } from '../contact-values';
defineOptions({ inheritAttrs: false, ownsFieldSegments: true });
const props = defineProps<ControlProps>();
const labels = useLabels();
const password = computed(() => props.field.config['inputType'] === 'password');
const showPassword = ref(false);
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
  !props.invalid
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
  <TextSuggestions
    v-if="suggestions"
    v-bind="{ ...props, ...$attrs }"
    @change="emit('change', $event)"
  >
    <template v-if="$slots.trailing" #trailing><slot name="trailing" /></template>
    <template v-if="$slots.fx" #fx><slot name="fx" /></template>
  </TextSuggestions>
  <FieldSegments v-else :ungrouped="!$slots.fx" :size="size" :invalid="invalid">
    <UInput
      v-bind="$attrs"
      :size="size"
      :variant="invalid ? 'outline' : controls.variant('input')"
      :color="invalid ? 'error' : undefined"
      :highlight="invalid || controls.isActive('input')"
      :id="id"
      :aria-label="label ?? field.key"
      :placeholder="heading && controls.isActive('input') ? undefined : placeholder"
      :aria-required="field.required"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      :model-value="String(input)"
      :ui="{
        base: [
          heading ? 'record-heading-input text-xl font-semibold' : '',
          variant === 'none' ? fieldFocusClasses.dormant : '',
          fieldFocusClasses.input,
        ].join(' '),
      }"
      :disabled="disabled"
      class="field-input-control min-w-0"
      :class="[
        heading ? 'w-fit max-w-full' : 'w-full field-text-input',
        { 'field-text-input--md': size !== 'sm', 'linear-input-empty': !heading && input === '' },
      ]"
      :data-quiet="quiet ? 'true' : undefined"
      :readonly="readOnly"
      :type="
        password
          ? showPassword
            ? 'text'
            : 'password'
          : email
            ? 'email'
            : field.type === 'url'
              ? 'url'
              : 'text'
      "
      :autocomplete="password ? 'new-password' : undefined"
      @update:model-value="emit('change', String($event))"
      @beforeinput="beforeInput"
      @paste="paste"
      @focus="controls.focus('input')"
      @blur="controls.blur('input', $event)"
    >
      <template #trailing>
        <UButton
          v-if="password"
          type="button"
          color="neutral"
          variant="link"
          :size="size"
          :aria-label="
            labels.t(showPassword ? 'nuxt.authForm.hidePassword' : 'nuxt.authForm.showPassword')
          "
          :aria-pressed="showPassword"
          :icon="showPassword ? 'i-tabler-eye-off' : 'i-tabler-eye'"
          @click.stop="showPassword = !showPassword"
        />
        <UButton
          v-if="link && !hideValueLink"
          type="button"
          :to="link"
          :target="email ? undefined : '_blank'"
          color="neutral"
          variant="link"
          :size="size"
          :aria-label="String(input)"
          :icon="email ? 'i-tabler-mail' : 'i-tabler-external-link'"
          @click.stop
        />
        <slot v-if="!controls.isActive('input')" name="trailing" />
        <ClearValueButton
          v-else-if="!field.required && !password && input !== ''"
          data-control-action="input"
          :disabled="disabled"
          @blur="controls.blur('input', $event)"
          @clear="emit('change', '')"
        /> </template
    ></UInput>
    <template v-if="$slots.fx" #fx><slot name="fx" /></template>
  </FieldSegments>
</template>
