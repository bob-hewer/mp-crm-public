<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { computed, ref, shallowRef } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import USelect from '@nuxt/ui/components/Select.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { configuredFieldDescriptor } from '@core/fields/configured-field';
import DateEditor from '@core/fields/views/DateEditor.vue';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import RecordForm from '@core/forms/RecordForm.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { operationsPort } from '../ports';
import { JobSubmission } from '@core/http/job-submission';
const emit = defineEmits<{
  saved: [];
  cancel: [];
}>();
const metadata = requireInjection(metadataPort);
const records = requireInjection(recordsPort);
const api = requireInjection(operationsPort);
const labels = useLabels();
const timingField = configuredFieldDescriptor('runAt', { type: 'datetime' });
const temporal = new TemporalHandler('datetime');
const notices = useNotifications();
const form = ref<InstanceType<typeof RecordForm>>();
const object = ref<string>();
const id = ref('');
const runAt = ref('');
const runAtIncomplete = ref(false);
const busy = ref(false);
const failure = ref<unknown>();
const loaded = shallowRef<{
  record: RecordEnvelope;
  descriptor: ObjectDescriptor;
}>();
const submission = new JobSubmission();
const catalogue = useQuery({
  queryKey: ['metadata', 'catalogue'],
  queryFn: ({ signal }) => metadata.catalogue(signal),
});
const objects = computed(
  () =>
    catalogue.data.value?.objects
      .filter((item) => item.persistence === 'physical' && item.actions['update'])
      .map((item) => item.key) ?? [],
);
async function load() {
  if (!object.value || busy.value) return;
  failure.value = undefined;
  loaded.value = undefined;
  busy.value = true;
  try {
    const [record, descriptor] = await Promise.all([
      records.get(object.value, id.value),
      metadata.object(object.value),
    ]);
    loaded.value = { record, descriptor };
  } catch (error) {
    failure.value = error;
  } finally {
    busy.value = false;
  }
}
async function enqueue(values: RecordValues) {
  if (!loaded.value || busy.value || runAtIncomplete.value) return;
  if (!Object.keys(values).length) {
    notices.error(labels.t('noJobChanges'));
    return;
  }
  busy.value = true;
  try {
    const timing = runAt.value
      ? temporal.fromInput(runAt.value, {
          field: timingField,
          locale: labels.locale.value,
          timeZone: labels.timeZone.value,
        })
      : undefined;
    await api.enqueue(
      submission.prepare({
        objectKey: loaded.value.record.objectKey,
        recordId: loaded.value.record.id,
        expectedVersion: loaded.value.record.version,
        values,
        ...(timing ? { runAt: timing } : {}),
      }),
    );
    notices.success('jobQueued');
    emit('saved');
  } catch (error) {
    if (!form.value?.reportError(error)) notices.error(error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <div class="space-y-4">
    <p class="text-sm text-muted">{{ labels.t('jobUpdateHelp') }}</p>
    <form class="flex flex-wrap gap-2" @submit.prevent="load">
      <USelect
        v-model="object"
        :items="objects"
        :placeholder="labels.t('object')"
        :disabled="busy"
      />
      <UInput v-model="id" placeholder="UUID" required class="grow" :disabled="busy" />
      <UButton type="submit" :loading="busy" :disabled="!object || !id">{{
        labels.t('loadRecord')
      }}</UButton>
    </form>
    <ErrorState v-if="failure" :error="failure" @retry="load" />
    <template v-if="loaded">
      <p class="text-xs text-muted">
        {{ loaded.record.objectKey }} · {{ loaded.record.id }} · v{{ loaded.record.version }}
      </p>
      <UFormField size="md" :label="`${labels.t('runAt')} (${labels.timeZone.value})`">
        <DateEditor
          :field="timingField"
          :invalid="Boolean(form?.validation.issues.runAt)"
          :input="runAt"
          :label="labels.t('runAt')"
          @change="runAt = String($event)"
          @incomplete="runAtIncomplete = $event"
          :disabled="busy"
        />
      </UFormField>
      <RecordForm
        ref="form"
        :key="`${loaded.record.id}:${loaded.record.version}`"
        :descriptor="loaded.descriptor"
        :original="loaded.record.values"
        :busy="busy"
        :save-disabled="runAtIncomplete"
        @save="enqueue"
        @cancel="emit('cancel')"
      />
    </template>
  </div>
</template>
