<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import UAuthForm, { type AuthFormField } from '@nuxt/ui/components/AuthForm.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { Form, FormError } from '@nuxt/ui';
import { newPasswordLength, passwordRequirementIssue } from '@core/auth/password-policy';
import { safeEmailUrl } from '@core/fields/contact-values';
import { passwordPairErrors } from '@core/forms/command-form';
import PasswordRequirements from '@core/forms/PasswordRequirements.vue';
import { ApiError } from '@core/http/errors';
import { useUiText } from '@core/i18n/ui-text';
import { routeNames } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import { sessionPort } from '@core/runtime/ports';
import ErrorState from '@core/ui/ErrorState.vue';
import { pageValidationIssues } from '@core/ui/page-validation';
import AuthPage from './AuthPage.vue';

const { api } = requireInjection(sessionPort);
const route = useRoute();
const router = useRouter();
const t = useUiText();
const form = ref<{
  state: Record<string, unknown>;
  formRef: Form<Record<string, unknown>> | null;
}>();
const controller = new AbortController();
const ready = ref(false);
const loading = ref(true);
const busy = ref(false);
const error = ref<unknown>();
const title = computed(() => t('authInitialSetupTitle'));
const required = ['email', 'displayName', 'password', 'passwordConfirmation'] as const;
const fields = computed<AuthFormField[]>(() => [
  {
    name: 'email',
    type: 'text',
    label: t('email'),
    required: true,
    autocomplete: 'email',
    autofocus: true,
  },
  {
    name: 'displayName',
    type: 'text',
    label: t('authFullName'),
    required: true,
    autocomplete: 'name',
  },
  {
    name: 'username',
    type: 'text',
    label: t('authOptionalUsername'),
    autocomplete: 'username',
  },
  {
    name: 'password',
    type: 'password',
    label: t('password'),
    help: t('formsPasswordRequirements'),
    required: true,
    autocomplete: 'new-password',
  },
  {
    name: 'passwordConfirmation',
    type: 'password',
    label: t('authConfirmPassword'),
    required: true,
    autocomplete: 'new-password',
  },
]);

function value(input: unknown): string {
  return typeof input === 'string' ? input : '';
}

function validate(state: Record<string, unknown>): FormError[] {
  const errors = required
    .filter(
      (name) => !(name.startsWith('password') ? value(state[name]) : value(state[name]).trim()),
    )
    .map((name): FormError => ({ name, message: t('required') }));
  const email = value(state['email']).trim();
  if (email && !safeEmailUrl(email)) errors.push({ name: 'email', message: t('invalidEmail') });
  const username = value(state['username']).trim();
  if (username && !/^[A-Za-z][A-Za-z0-9._]{7,253}$/.test(username)) {
    errors.push({ name: 'username', message: t('authAtLeast8CharactersLatinLettersDigits') });
  }
  const password = value(state['password']);
  const { minLength, maxLength } = newPasswordLength;
  const passwordIssue = passwordRequirementIssue(password, minLength, maxLength);
  if (password && passwordIssue) {
    const message =
      passwordIssue === 'tooShort'
        ? t('formsAtLeastValue1Characters', minLength)
        : passwordIssue === 'tooLong'
          ? t('formsNoMoreThanValue1Characters', maxLength)
          : t('formsPasswordInvalidCharacter');
    errors.push({ name: 'password', message });
  }
  if (password && state['passwordConfirmation']) errors.push(...passwordPairErrors(state));
  return errors;
}

function clearSecrets() {
  if (form.value) {
    form.value.state['password'] = '';
    form.value.state['passwordConfirmation'] = '';
  }
}

async function login() {
  clearSecrets();
  await router.replace({ name: routeNames.login, query: { returnTo: route.query['returnTo'] } });
}

async function checkStatus() {
  error.value = undefined;
  loading.value = true;
  try {
    const { pending } = await api.initialSetupStatus(controller.signal);
    if (controller.signal.aborted) return;
    if (pending) ready.value = true;
    else await login();
  } catch (cause) {
    error.value = cause;
  } finally {
    loading.value = false;
  }
}

async function submit() {
  if (busy.value || !form.value) return;
  const { email, displayName, username, password } = form.value.state;
  const loginName = value(username).trim();
  busy.value = true;
  error.value = undefined;
  try {
    await api.claimInitialAdministrator(
      {
        email: value(email).trim(),
        displayName: value(displayName).trim(),
        password: value(password),
        ...(loginName ? { username: loginName } : {}),
      },
      controller.signal,
    );
    if (!controller.signal.aborted) await login();
  } catch (cause) {
    const issues = pageValidationIssues(cause, t);
    if (issues.some((issue) => issue.field)) {
      form.value?.formRef?.setErrors(
        issues.map(({ field, description }) => ({ name: field ?? '', message: description })),
      );
    } else {
      if (cause instanceof ApiError && cause.code === 'CONFLICT') await checkStatus();
      if (!controller.signal.aborted) error.value = cause;
    }
  } finally {
    busy.value = false;
  }
}

onMounted(checkStatus);
onScopeDispose(() => {
  controller.abort();
  clearSecrets();
});
</script>

<template>
  <AuthPage :panel-label="title">
    <UAuthForm
      v-if="ready"
      ref="form"
      :title="title"
      :fields="fields"
      :validate="validate"
      :validate-on="[]"
      :disabled="busy"
      :loading="busy"
      :submit="{ label: t('authCreateAdministrator'), block: true, trailingIcon: undefined }"
      :ui="{ header: 'text-left', title: 'text-[26px] leading-tight', form: 'space-y-5' }"
      @submit="submit"
    >
      <template #title
        ><h1>{{ title }}</h1></template
      >
      <template #password-help>
        <PasswordRequirements :value="value(form?.state['password'])" />
      </template>
      <template #validation><ErrorState v-if="error" :error="error" /></template>
    </UAuthForm>
    <template v-else>
      <h1 class="text-[26px] leading-tight font-semibold">{{ title }}</h1>
      <p v-if="loading">{{ t('loading') }}</p>
      <template v-else-if="error">
        <ErrorState :error="error" />
        <UButton color="neutral" variant="outline" @click="checkStatus">{{ t('retry') }}</UButton>
      </template>
    </template>
  </AuthPage>
</template>
