<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import ErrorState from '@core/ui/ErrorState.vue';
import { computed, onMounted, onScopeDispose, ref, shallowRef } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import UButton from '@nuxt/ui/components/Button.vue';
import CommandAuthForm from '@core/forms/CommandAuthForm.vue';
import { commandForm, passwordFields, passwordPairErrors } from '@core/forms/command-form';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import type { RecordValues } from '@core/records/contracts';
import type { AuthApi } from '@core/auth/auth-api';
import { requireInjection } from '@core/runtime/injection';
import { sessionPort } from '@core/runtime/ports';
import { routePaths } from '@core/routing/routes';
import AuthPage from './AuthPage.vue';
const uiText = useUiText();
const { api, coordinator } = requireInjection(sessionPort);
const route = useRoute();
const router = useRouter();
let token = new URLSearchParams(route.hash.slice(1)).get('token') ?? '';
const recovery = shallowRef<Awaited<ReturnType<AuthApi['passwordReset']>>>();
const busy = ref(false);
const error = ref<unknown>('');
const done = ref(false);
const dirty = ref(false);
const form = ref<InstanceType<typeof CommandAuthForm>>();
const descriptor = computed(() => {
  if (!recovery.value) return undefined;
  const source = recovery.value.metadata;
  const username = source.fields.find((field) => field.key === 'username');
  if (!username) throw new LocalizedError('authTheResetFormIsMissingAUsername');
  return commandForm({
    ...source,
    fields: [
      { ...username, required: true, config: { ...username.config, minLength: 8, maxLength: 254 } },
      ...passwordFields(username),
    ],
  });
});
function validate(values: RecordValues) {
  return [
    ...passwordPairErrors(values),
    ...(/^[A-Za-z][A-Za-z0-9._]{7,253}$/.test(String(values['username'] ?? '').trim())
      ? []
      : [
          {
            name: 'username',
            message: translateUi('authAtLeast8CharactersLatinLettersDigits'),
          },
        ]),
  ];
}
const leaving = useUnsavedChanges({
  dirty: () => dirty.value,
  busy: () => busy.value,
  sameSession: (to, from) => done.value && to.path === from.path && to.hash === '',
  save: async () => {
    const values = form.value?.collect();
    return values ? accept(values) : false;
  },
});
async function load() {
  error.value = '';
  try {
    recovery.value = await api.passwordReset(token);
  } catch (cause) {
    error.value = cause;
  }
}
async function accept(values: RecordValues) {
  if (busy.value) return false;
  const { username, password, passwordConfirmation } = values;
  if (
    typeof username !== 'string' ||
    typeof password !== 'string' ||
    typeof passwordConfirmation !== 'string'
  )
    return false;
  busy.value = true;
  error.value = '';
  try {
    await api.acceptPasswordReset(token, password, passwordConfirmation, username);
    const session = coordinator.current();
    const resetCurrentUser =
      session?.authenticated === true && session.user.id === recovery.value?.user.id;
    form.value?.reset();
    dirty.value = false;
    done.value = true;
    token = '';
    recovery.value = undefined;
    await router.replace({ path: route.path, hash: '' });
    if (resetCurrentUser) coordinator.expire();
    return true;
  } catch (cause) {
    error.value = cause;
    return false;
  } finally {
    busy.value = false;
  }
}
onMounted(load);
onScopeDispose(() => {
  token = '';
});
</script>
<template>
  <AuthPage>
    <template v-if="done">
      <h1 class="text-[26px] leading-tight font-semibold">{{ uiText('authPasswordChanged') }}</h1>
      <p>{{ uiText('authSignInWithYourNewPasswordPrevious') }}</p>
      <UButton block @click="router.push(routePaths.login)">{{ uiText('login') }}</UButton>
    </template>
    <CommandAuthForm
      v-else-if="descriptor && recovery"
      ref="form"
      :descriptor="descriptor"
      :preset="recovery.user.values"
      :busy="busy"
      :error="error"
      :title="uiText('authResetPassword')"
      :submit-label="uiText('authSetPassword')"
      :labels="{
        username: uiText('authUsername'),
        password: uiText('resetPassword'),
        passwordConfirmation: uiText('authConfirmPassword'),
      }"
      :validate-values="validate"
      @save="accept"
      @dirty="dirty = $event"
    />
    <template v-else>
      <h1 class="text-[26px] leading-tight font-semibold">{{ uiText('authResetPassword') }}</h1>
      <ErrorState v-if="error" :error="error" />
      <p v-else>{{ uiText('loading') }}</p>
      <UButton v-if="error" color="neutral" variant="outline" @click="load">{{
        uiText('retry')
      }}</UButton>
    </template>
    <template #dialogs
      ><UnsavedChangesDialog
        :open="leaving.open.value"
        :busy="leaving.saving.value"
        @save="leaving.saveAndLeave"
        @discard="leaving.discard"
        @cancel="leaving.cancel"
    /></template>
  </AuthPage>
</template>
