<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import ErrorState from '@core/ui/ErrorState.vue';
import { onMounted, onScopeDispose, ref } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import UAuthForm from '@nuxt/ui/components/AuthForm.vue';
import type { FormError } from '@nuxt/ui';
import { requireInjection } from '@core/runtime/injection';
import { sessionPort } from '@core/runtime/ports';
import { useLabels } from '@core/i18n/use-labels';
import { safeReturn } from '@core/auth/safe-return';
import { routeNames } from '@core/routing/routes';
import AuthPage from './AuthPage.vue';
const { api, coordinator } = requireInjection(sessionPort);
const router = useRouter();
const route = useRoute();
const labels = useLabels();
const form = ref<{ state: Record<string, unknown> }>();
const busy = ref(false);
const showLogin = ref(false);
const error = ref<unknown>('');
const validationError = ref('');
const setupRequest = new AbortController();
const fields = [
  {
    name: 'identifier',
    type: 'text' as const,
    get label() {
      return translateUi('authUsername');
    },
    get help() {
      return translateUi('authYouCanAlsoSignInByEmail');
    },
    required: true,
    error: false,
    defaultValue: '',
    autocomplete: 'username',
    autofocus: true,
  },
  {
    name: 'password',
    type: 'password' as const,
    get label() {
      return translateUi('password');
    },
    required: true,
    error: false,
    defaultValue: '',
    autocomplete: 'current-password',
  },
  {
    name: 'rememberMe',
    type: 'checkbox' as const,
    get label() {
      return translateUi('authRememberMe');
    },
    defaultValue: false,
  },
];
function validate(state: Record<string, unknown>): FormError[] {
  const errors = ['identifier', 'password']
    .filter((key) => typeof state[key] !== 'string' || !state[key])
    .map((name) => ({ name, message: labels.t('required') }));
  validationError.value = errors
    .map((issue) =>
      translateUi(
        'authFieldValidation',
        translateUi(issue.name === 'identifier' ? 'authUsername' : 'password'),
        issue.message,
      ),
    )
    .join('\n');
  return errors;
}
async function submit() {
  if (busy.value || !form.value) return;
  const { identifier, password, rememberMe } = form.value.state;
  if (typeof identifier !== 'string' || typeof password !== 'string') return;
  busy.value = true;
  error.value = '';
  try {
    await coordinator.login(identifier.trim(), password, rememberMe === true);
    form.value.state['password'] = '';
    await router.replace(safeReturn(route.query['returnTo']));
  } catch (cause) {
    if (form.value) form.value.state['password'] = '';
    error.value = cause;
  } finally {
    busy.value = false;
  }
}
onScopeDispose(() => {
  setupRequest.abort();
  if (form.value) form.value.state['password'] = '';
});
onMounted(async () => {
  try {
    const session = await coordinator.ensure();
    if (setupRequest.signal.aborted) return;
    if (session.authenticated) {
      await router.replace(safeReturn(route.query['returnTo']));
      return;
    }
    const setup = await api.initialSetupStatus(setupRequest.signal);
    if (setup.pending && !setupRequest.signal.aborted) {
      await router.replace({
        name: routeNames.initialSetup,
        query: { returnTo: route.query['returnTo'] },
      });
      return;
    }
  } catch {
    /* A transient session or setup read failure leaves login usable. */
  }
  if (!setupRequest.signal.aborted) showLogin.value = true;
});
</script>
<template>
  <AuthPage>
    <!-- Validate on submit so a disappearing error cannot move the button during a click. -->
    <UAuthForm
      v-if="showLogin"
      ref="form"
      :title="labels.t('login')"
      :fields="fields"
      :validate="validate"
      :validate-on="[]"
      :disabled="busy"
      :loading="busy"
      :submit="{ label: labels.t('login'), block: true, trailingIcon: undefined }"
      :ui="{ header: 'text-left', title: 'text-[26px] leading-tight', form: 'space-y-5' }"
      @submit="submit"
    >
      <template #title
        ><h1>{{ labels.t('login') }}</h1></template
      >
      <template #validation>
        <ErrorState v-if="error" :error="error" />
        <p v-if="validationError" class="text-sm text-error whitespace-pre-line" role="alert">
          {{ validationError }}
        </p>
      </template>
    </UAuthForm>
    <p v-else role="status">{{ labels.t('loading') }}</p>
  </AuthPage>
</template>
