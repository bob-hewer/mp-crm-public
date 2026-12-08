<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import { workflowsPort } from '../ports';
const uiText = useUiText();

const props = defineProps<{ objectKey: string }>();
const emit = defineEmits<{ created: [field: string] }>();
const api = requireInjection(workflowsPort);
const cache = useQueryClient();
const notices = useNotifications();
const open = ref(false);
const key = ref('');
const type = ref('short_text');
const external = ref(false);
const busy = ref(false);
const types = [
  {
    value: 'short_text',
    get label() {
      return translateUi('richTextText');
    },
  },
  {
    value: 'long_text',
    get label() {
      return translateUi('automationsLongText');
    },
  },
  {
    value: 'integer',
    get label() {
      return translateUi('fieldType_integer');
    },
  },
  {
    value: 'decimal',
    get label() {
      return translateUi('automationsDecimalNumber');
    },
  },
  {
    value: 'boolean',
    get label() {
      return translateUi('uiFlag');
    },
  },
  {
    value: 'date',
    get label() {
      return translateUi('fieldType_date');
    },
  },
  {
    value: 'datetime',
    get label() {
      return translateUi('fieldType_datetime');
    },
  },
  {
    value: 'duration',
    get label() {
      return translateUi('scheduleDuration');
    },
  },
];
async function save() {
  if (busy.value) return;
  busy.value = true;
  try {
    const result = await api.createServiceField(
      props.objectKey,
      key.value,
      type.value,
      external.value,
    );
    await Promise.all([
      cache.invalidateQueries({ queryKey: ['workflow-metadata'] }),
      cache.invalidateQueries({ queryKey: ['metadata'] }),
    ]);
    emit('created', result.field);
    open.value = false;
    key.value = '';
    external.value = false;
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <UButton v-if="!open" size="sm" variant="outline" icon="i-tabler-plus" @click="open = true">{{
    uiText('automationsCreateServiceField')
  }}</UButton>
  <fieldset v-else class="grid gap-2 rounded border border-default p-3" :disabled="busy">
    <legend>{{ uiText('automationsObjectServiceField') }} {{ objectKey }}</legend>
    <UFormField :label="uiText('fieldKey')">
      <UInput v-model="key" :placeholder="uiText('workflowResultKeyExample')" />
    </UFormField>
    <UFormField :label="uiText('automationsValueType')">
      <USelect v-model="type" :items="types" />
    </UFormField>
    <UCheckbox v-model="external" :label="uiText('automationsPublishInExternalAPI')" />
    <div class="flex justify-end gap-2">
      <UButton color="neutral" variant="ghost" @click="open = false">{{ uiText('cancel') }}</UButton
      ><UButton :loading="busy" :disabled="!/^[a-z][A-Za-z0-9]{0,62}$/.test(key)" @click="save">{{
        uiText('automationsPublishField')
      }}</UButton>
    </div>
  </fieldset>
</template>
