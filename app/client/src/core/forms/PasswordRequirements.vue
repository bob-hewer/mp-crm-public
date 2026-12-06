<script setup lang="ts">
import { computed } from 'vue';
import UIcon from '@nuxt/ui/components/Icon.vue';
import { useUiText } from '@core/i18n/ui-text';
import { newPasswordLength, passwordRequirementIssue } from '@core/auth/password-policy';

const props = defineProps<{ value: string }>();
const t = useUiText();
const { minLength, maxLength } = newPasswordLength;
const issue = computed(() => passwordRequirementIssue(props.value, minLength, maxLength));
const requirements = computed(() => [
  { key: 'formsAtLeastValue1Characters', limit: minLength, met: issue.value !== 'tooShort' },
  { key: 'formsNoMoreThanValue1Characters', limit: maxLength, met: issue.value !== 'tooLong' },
]);
</script>

<template>
  <div class="space-y-1" aria-live="polite">
    <ul class="space-y-1">
      <li v-for="requirement in requirements" :key="requirement.key" class="flex items-start gap-1">
        <UIcon
          :name="value ? (requirement.met ? 'i-tabler-check' : 'i-tabler-x') : 'i-tabler-minus'"
          class="mt-0.5 size-4 shrink-0"
          :class="value ? (requirement.met ? 'text-success' : 'text-error') : undefined"
          aria-hidden="true"
        />
        <span>
          {{ t(requirement.key, requirement.limit)
          }}<span v-if="value" class="sr-only">{{
            ' ' +
            t(requirement.met ? 'formsPasswordRequirementMet' : 'formsPasswordRequirementUnmet')
          }}</span>
        </span>
      </li>
    </ul>
    <p v-if="issue === 'invalidUnicode'" class="text-error">
      {{ t('formsPasswordInvalidCharacter') }}
    </p>
  </div>
</template>
