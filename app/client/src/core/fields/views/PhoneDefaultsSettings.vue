<script setup lang="ts">
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { computed, nextTick, ref, watch } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import ErrorState from '@core/ui/ErrorState.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import { initialPhoneDefaults, type PhoneDefaults } from '../contact-values';
import {
  phoneDefaultsKey,
  phoneDefaultsPort,
  usePhoneDefaults,
  type PhoneDefaultsResponse,
} from '../phone-defaults';
import PhoneFormatSettings from './PhoneFormatSettings.vue';

const api = requireInjection(phoneDefaultsPort);
const query = usePhoneDefaults()!;
const cache = useQueryClient();
const labels = useLabels();
const draft = ref<PhoneDefaults>({ ...initialPhoneDefaults });
const baseline = ref<PhoneDefaults>({ ...initialPhoneDefaults });
const revision = ref<number>();
const error = ref<unknown>();
const errorMessage = computed(() =>
  error.value ? publicErrorDescription(error.value) : undefined,
);
const actions = ref<HTMLElement>();
const saving = ref(false);
const dirty = computed(
  () =>
    revision.value !== undefined &&
    (draft.value.defaultCountry !== baseline.value.defaultCountry ||
      draft.value.displayFormat !== baseline.value.displayFormat),
);
function accept(value: PhoneDefaultsResponse) {
  revision.value = value.revision;
  baseline.value = { defaultCountry: value.defaultCountry, displayFormat: value.displayFormat };
  draft.value = { ...baseline.value };
}
watch(
  query.data,
  (value) => {
    if (!value || (revision.value !== undefined && dirty.value)) return;
    accept(value);
  },
  { immediate: true },
);
async function save() {
  if (revision.value === undefined || saving.value) return;
  saving.value = true;
  error.value = undefined;
  try {
    const result = await api.save(revision.value, draft.value);
    accept(result);
    cache.setQueryData(phoneDefaultsKey, result);
  } catch (failure) {
    error.value = failure;
  } finally {
    saving.value = false;
  }
  if (error.value) {
    await nextTick();
    actions.value?.querySelector<HTMLButtonElement>('button')?.focus();
  }
}
async function reload() {
  if (saving.value) return;
  saving.value = true;
  try {
    const result = await query.refetch();
    if (result.error) throw result.error;
    if (result.data) {
      accept(result.data);
      error.value = undefined;
    }
  } catch (failure) {
    error.value = failure;
  } finally {
    saving.value = false;
  }
  if (error.value) {
    await nextTick();
    actions.value?.querySelector<HTMLButtonElement>('button')?.focus();
  }
}
</script>
<template>
  <section id="phone-defaults" class="panel mt-5 space-y-4">
    <h2 class="font-semibold">{{ labels.t('phoneDefaults') }}</h2>
    <ErrorState
      v-if="query.error.value && !query.data.value"
      :error="query.error.value"
      @retry="query.refetch()"
    />
    <LoadingState v-else-if="!query.data.value" />
    <template v-else>
      <p class="text-xs text-muted">
        {{ labels.t('serverTimeZone') }}: {{ query.data.value.timeZone }} ·
        {{ query.data.value.detectedCountry ?? labels.t('phoneCountryNotDetected') }}
      </p>
      <fieldset :disabled="saving">
        <PhoneFormatSettings
          :config="{ ...draft }"
          @change="
            draft = {
              defaultCountry:
                typeof $event['defaultCountry'] === 'string' ? $event['defaultCountry'] : null,
              displayFormat: $event['displayFormat'] as PhoneDefaults['displayFormat'],
            }
          "
        />
      </fieldset>
      <div ref="actions" class="flex gap-2">
        <FieldErrorTooltip :error="errorMessage" interactive>
          <template #default="{ invalid, describedBy }">
            <UButton
              :loading="saving"
              :disabled="!dirty"
              :aria-invalid="invalid || undefined"
              :aria-describedby="describedBy"
              @click="save"
              >{{ labels.t('save') }}</UButton
            >
          </template>
          <template #actions>
            <UButton color="neutral" variant="outline" :disabled="saving" @click="reload">
              {{ labels.t('reload') }}
            </UButton>
          </template>
        </FieldErrorTooltip>
      </div>
    </template>
  </section>
</template>
