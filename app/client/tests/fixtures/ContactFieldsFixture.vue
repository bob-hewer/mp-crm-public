<script setup lang="ts">
import { provide, ref } from 'vue';
import { useRecordValidation, recordValidationContext } from '@core/forms/record-validation';
import UApp from '@nuxt/ui/components/App.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import FieldValue from '@core/fields/FieldValue.vue';
import PageMessageHost from '@core/ui/PageMessageHost.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import PhoneDefaultsSettings from '@core/fields/views/PhoneDefaultsSettings.vue';
import FieldDialog from '@platform/configuration/views/FieldDialog.vue';
import WorkingHoursControl from '@core/resources/WorkingHoursControl.vue';
import registry from '@resources/fields/Core/registry.json';
import { field, object, bundle } from '../unit/fixtures';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { ApiError } from '@core/http/errors';
import { useNotificationHistory } from '@core/shell/ui-state';
import type { FieldSource } from '@platform/configuration/application/contracts';

const fields = [
  field('name'),
  field('email', 'email'),
  field('phone', 'phone'),
  field('emails', 'multi_email'),
  field('phones', 'multi_phone'),
  field('website', 'url'),
];
const metadata = object(fields);
provide(
  recordValidationContext,
  useRecordValidation(() => metadata.key),
);
const values = ref<RecordValues>({
  name: 'Дмитрий',
  email: 'user@example.com',
  phone: '+79876543210',
  emails: ['one@example.com', 'two@example.com'],
  phones: ['+79876543210', '+12133734253'],
  website: 'https://example.com',
});
const form = ref<InstanceType<typeof RecordForm>>();
const result = ref('');
const fieldDialog = ref(false);
const fieldResult = ref('');
const rejectInline = ref(false);
const automatic = ref(false);
const hours = ref<string[]>([]);
const rejectedHours = ref(false);
const notifications = useNotificationHistory();
notifications.clear();
const types = Object.keys(registry)
  .filter((key) => key !== 'unsupported')
  .map((key) => ({ key }));
function save() {
  const next = form.value?.collect();
  result.value = JSON.stringify(next ?? null);
  if (!next) return;
  try {
    rejectSave(next);
    values.value = { ...values.value, ...next };
  } catch (error) {
    form.value?.reportError(error);
  }
}
function rejectSave(next: RecordValues) {
  const crossFieldFailure = next.email === 'crossfield@example.com';
  if (!crossFieldFailure && !rejectInline.value) return;
  rejectInline.value = false;
  const reason = crossFieldFailure
    ? 'Укажите телефон для этого адреса'
    : 'Этот email уже используется';
  throw new ApiError(422, 'VALIDATION_FAILED', reason, undefined, {
    validationMessage: {
      key: 'recordFieldValidation',
      values: [reason],
      field: crossFieldFailure ? 'phone' : 'email',
      row: null,
    },
  });
}
function inlineSave(
  next: RecordValues,
  accepted: (values?: RecordValues) => void,
  finished?: (error?: unknown) => void,
) {
  try {
    rejectSave(next);
  } catch (error) {
    finished?.(error);
    return;
  }
  values.value = { ...values.value, ...next };
  accepted(next);
  finished?.();
}
async function inlineAutosave(next: RecordValues): Promise<RecordEnvelope> {
  rejectSave(next);
  values.value = { ...values.value, ...next };
  return {
    objectKey: 'WorkItem',
    id: '00000000-0000-0000-0000-000000000001',
    version: 2,
    deletedAt: null,
    values: values.value,
  };
}
async function saveField(
  key: string,
  field: FieldSource,
  label: string,
  options?: { unique?: boolean },
) {
  fieldResult.value = JSON.stringify({ key, field, label, options });
}
function legacy() {
  values.value = {
    ...values.value,
    phone: 'старый неверный телефон',
    email: 'старый неверный email',
  };
}
async function saveHours(value: string[]) {
  if (rejectedHours.value) {
    rejectedHours.value = false;
    throw new ApiError(422, 'VALIDATION_FAILED', 'Рабочие интервалы пересекаются', undefined, {
      validationMessage: {
        key: 'recordFieldValidation',
        values: ['Рабочие интервалы пересекаются'],
        field: 'workingHours',
        row: null,
      },
    });
  }
  hours.value = value;
  return true;
}
</script>
<template>
  <UApp>
    <PageMessageHost />
    <main class="mx-auto max-w-6xl space-y-6 p-4">
      <h1 class="text-xl font-semibold">Контактные поля</h1>
      <div class="flex flex-wrap gap-2">
        <UButton data-create-field @click="fieldDialog = true">Добавить поле</UButton>
        <UButton data-reject-save @click="rejectInline = true"
          >Отклонить следующее сохранение</UButton
        >
        <UButton data-automatic @click="automatic = !automatic">{{
          automatic ? 'Автосохранение включено' : 'Включить автосохранение'
        }}</UButton>
        <span data-notification-count>{{ notifications.entries.length }}</span>
      </div>
      <section class="grid gap-3 rounded-lg bg-elevated p-3" style="max-width: 660px" data-inline>
        <h2>Просмотр и редактирование</h2>
        <div
          v-for="item in fields.filter((item) => ['email', 'phone', 'url'].includes(item.type))"
          :key="item.key"
          class="grid gap-1"
        >
          <span>{{ item.key }}</span>
          <InlineFieldEditor
            :field="item"
            :value="values[item.key]"
            object-key="WorkItem"
            model-revision="fixture"
            quiet
            :automatic="automatic"
            :autosave="automatic ? inlineAutosave : undefined"
            @save="inlineSave"
          />
        </div>
      </section>
      <section style="max-width: 660px" data-form>
        <h2>Общая форма</h2>
        <RecordForm ref="form" :descriptor="metadata" :original="values" />
        <div class="mt-3 flex gap-3">
          <UButton data-save @click="save">Сохранить</UButton
          ><UButton data-legacy color="neutral" @click="legacy">Неверные старые значения</UButton>
        </div>
        <pre data-result>{{ result }}</pre>
      </section>
      <section class="grid gap-2" style="max-width: 640px" data-read>
        <div v-for="item in fields" :key="item.key" :data-read-field="item.key">
          <FieldValue :field="item" :value="values[item.key]" control />
        </div>
      </section>
      <PhoneDefaultsSettings />
      <section data-hours class="space-y-2">
        <UButton data-reject-hours @click="rejectedHours = true">Отклонить рабочие часы</UButton>
        <WorkingHoursControl :value="hours" :save="saveHours" />
        <pre data-saved-hours>{{ JSON.stringify(hours) }}</pre>
      </section>
      <pre data-field-result>{{ fieldResult }}</pre>
      <FieldDialog
        v-model:open="fieldDialog"
        :entity="bundle.entities[0]!"
        :bundle="bundle"
        :types="types"
        :persist="saveField"
      />
    </main>
  </UApp>
</template>
