<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import ErrorState from '@core/ui/ErrorState.vue';
import { computed, onMounted, onScopeDispose, ref, shallowRef } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import UButton from '@nuxt/ui/components/Button.vue';
import CommandAuthForm from '@core/forms/CommandAuthForm.vue';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import { commandForm, passwordFields, passwordPairErrors } from '@core/forms/command-form';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import type { RecordValues } from '@core/records/contracts';
import type { AuthApi } from '@core/auth/auth-api';
import { requireInjection } from '@core/runtime/injection';
import { sessionPort } from '@core/runtime/ports';
import { routePaths } from '@core/routing/routes';
import AuthPage from './AuthPage.vue';
const uiText = useUiText();
const { api } = requireInjection(sessionPort);
const route = useRoute();
const router = useRouter();
let token = new URLSearchParams(route.hash.slice(1)).get('token') ?? '';
const invitation = shallowRef<Awaited<ReturnType<AuthApi['invitation']>>>();
const error = ref<unknown>('');
const busy = ref(false);
const done = ref(false);
const step = ref(1);
const credentialsDirty = ref(false);
const profileDirty = ref(false);
const credentials = shallowRef<RecordValues>();
const credentialForm = ref<InstanceType<typeof CommandAuthForm>>();
const profileForm = ref<InstanceType<typeof CommandAuthForm>>();
const descriptor = computed(() => {
  if (!invitation.value) return undefined;
  const source = invitation.value.metadata;
  const username = source.fields.find((field) => field.key === 'username');
  if (!username) throw new LocalizedError('authTheInvitationIsMissingAUsernameField');
  return commandForm({
    ...source,
    fields: [
      { ...username, required: true, config: { ...username.config, minLength: 8, maxLength: 254 } },
      ...passwordFields(username),
    ],
  });
});
const profile = computed(() => {
  if (!invitation.value) return undefined;
  const source = invitation.value.metadata;
  return commandForm({
    ...source,
    fields: source.fields
      .filter((field) => !['username', 'email'].includes(field.key))
      .map((field) =>
        field.key === 'displayName'
          ? { ...field, required: true, config: { ...field.config, minLength: 1, maxLength: 200 } }
          : field,
      ),
  });
});
function credentialErrors(values: RecordValues) {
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
function profileErrors(values: RecordValues) {
  return typeof values['displayName'] === 'string' && values['displayName'].trim()
    ? []
    : [{ name: 'displayName', message: translateUi('authEnterYourFullName') }];
}
function next(values: RecordValues) {
  credentials.value = values;
  error.value = '';
  step.value = 2;
}
async function saveForDeparture() {
  if (step.value === 1) {
    const values = credentialForm.value?.collect();
    if (values) next(values);
    return false;
  }
  const values = profileForm.value?.collect();
  return values ? await accept(values) : false;
}
const leaving = useUnsavedChanges({
  dirty: () => credentialsDirty.value || profileDirty.value,
  busy: () => busy.value,
  sameSession: (to, from) => done.value && to.path === from.path && to.hash === '',
  save: saveForDeparture,
});
async function load() {
  error.value = '';
  try {
    invitation.value = await api.invitation(token);
  } catch (cause) {
    error.value = cause;
  }
}
async function accept(values: RecordValues) {
  if (busy.value || !invitation.value || !credentials.value) return false;
  const { username, password, passwordConfirmation } = credentials.value;
  if (
    typeof username !== 'string' ||
    typeof password !== 'string' ||
    typeof passwordConfirmation !== 'string'
  )
    return false;
  busy.value = true;
  error.value = '';
  try {
    await api.acceptInvitation(
      token,
      invitation.value.user.version,
      { ...values, username },
      password,
      passwordConfirmation,
    );
    credentialForm.value?.reset();
    profileForm.value?.reset();
    credentials.value = undefined;
    credentialsDirty.value = profileDirty.value = false;
    done.value = true;
    token = '';
    invitation.value = undefined;
    await router.replace({ path: route.path, hash: '' });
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
  credentials.value = undefined;
});
</script>
<template>
  <AuthPage>
    <template v-if="done">
      <h1 class="text-[26px] leading-tight font-semibold">
        {{ uiText('authYourAccountIsReady') }}
      </h1>
      <p>{{ uiText('authSignInWithTheUsernameAndPassword') }}</p>
      <UButton block @click="router.push(routePaths.login)">{{ uiText('login') }}</UButton>
    </template>
    <template v-else-if="descriptor && profile && invitation">
      <CommandAuthForm
        v-show="step === 1"
        ref="credentialForm"
        :descriptor="descriptor"
        :preset="invitation.user.values"
        :busy="busy"
        :title="uiText('authRegistration')"
        :description="uiText('authStep1Of2')"
        :submit-label="uiText('next')"
        :labels="{
          username: uiText('authUsername'),
          password: uiText('password'),
          passwordConfirmation: uiText('authConfirmPassword'),
        }"
        :validate-values="credentialErrors"
        @save="next"
        @dirty="credentialsDirty = $event"
      />
      <div v-show="step === 2" class="space-y-5">
        <CommandAuthForm
          ref="profileForm"
          :descriptor="profile"
          :preset="invitation.user.values"
          :readonly-fields="invitation.metadata.fields.filter((field) => field.key === 'email')"
          :busy="busy"
          :error="error"
          :title="uiText('authRegistration')"
          :description="uiText('authStep2Of2')"
          :submit-label="uiText('authFinishRegistration')"
          :labels="{ displayName: uiText('authFullName'), email: 'Email' }"
          :validate-values="profileErrors"
          @save="accept"
          @dirty="profileDirty = $event"
        />
        <UButton color="neutral" variant="outline" block :disabled="busy" @click="step = 1">{{
          uiText('back')
        }}</UButton>
      </div>
      <UButton
        color="neutral"
        variant="ghost"
        block
        :disabled="busy"
        @click="router.push(routePaths.login)"
        >{{ uiText('cancel') }}</UButton
      >
    </template>
    <template v-else>
      <h1 class="text-[26px] leading-tight font-semibold">{{ uiText('authRegistration') }}</h1>
      <ErrorState v-if="error" :error="error" />
      <p v-else>{{ uiText('authLoadingInvitation') }}</p>
      <UButton v-if="error" color="neutral" variant="outline" @click="load">{{
        uiText('retry')
      }}</UButton>
    </template>
    <template #dialogs>
      <UnsavedChangesDialog
        :open="leaving.open.value"
        :busy="leaving.saving.value"
        @save="leaving.saveAndLeave"
        @discard="leaving.discard"
        @cancel="leaving.cancel"
      />
    </template>
  </AuthPage>
</template>
