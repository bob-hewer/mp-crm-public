<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { useLabels } from '@core/i18n/use-labels';
import { invalidateConfiguration } from '@core/query/invalidation';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import { configurationPort } from '../ports';
import type { RetiredField, RetirementAction } from '../application/field-retirements-api';

const { api } = requireInjection(configurationPort);
const { t, entity } = useLabels();
const notices = useNotifications();
const cache = useQueryClient();
const open = ref(false);
const busy = ref(false);
const fields = ref<RetiredField[]>([]);
const confirm = ref<Record<string, string>>({});
const targets = ref<Record<string, string>>({});
const actions = ref<Record<string, RetirementAction>>({});

async function refresh(afterRebuild = true) {
  if (busy.value) return;
  busy.value = true;
  try {
    fields.value = (await api.retirements.pending()).fields;
    actions.value = {};
    targets.value = {};
    confirm.value = {};
    open.value = fields.value.length > 0 || !afterRebuild;
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}

function ready(field: RetiredField) {
  const action = actions.value[field.decisionId];
  if (action === 'delete') return confirm.value[field.decisionId] === field.fieldKey;
  if (action === 'transfer') return !!targets.value[field.decisionId];
  return action === 'keep';
}

async function resolve(field: RetiredField) {
  const action = actions.value[field.decisionId];
  if (busy.value || !action || !ready(field)) return;
  busy.value = true;
  try {
    fields.value = (
      await api.retirements.resolve(
        field,
        action,
        targets.value[field.decisionId],
        confirm.value[field.decisionId],
      )
    ).fields;
    if (!fields.value.length) open.value = false;
    if (action !== 'keep') await invalidateConfiguration(cache);
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}

defineExpose({ refresh });
</script>

<template>
  <UButton
    color="neutral"
    variant="outline"
    icon="i-tabler-archive"
    :loading="busy && !open"
    @click="refresh(false)"
  >
    {{ t('fieldRetirements') }}
  </UButton>
  <UModal v-model:open="open" :title="t('fieldRetirements')" :dismissible="!busy" :close="!busy">
    <template #body>
      <p v-if="!fields.length">{{ t('noFieldRetirements') }}</p>
      <ul v-else class="divide-y divide-default">
        <li
          v-for="field in fields"
          :key="field.decisionId"
          class="flex flex-wrap items-end gap-3 py-3"
        >
          <div>
            <strong>{{ field.title }}</strong>
            <div class="text-sm text-muted">
              {{ entity(field.objectKey) }} ·
              <code>{{ field.objectKey }}.{{ field.fieldKey }}</code>
            </div>
          </div>
          <USelect
            v-model="actions[field.decisionId]"
            :items="[
              { label: t('retirementKeep'), value: 'keep' },
              {
                label: t('retirementTransfer'),
                value: 'transfer',
                disabled: !field.targets.length,
              },
              { label: t('retirementDelete'), value: 'delete' },
            ]"
            :aria-label="t('actions')"
            :placeholder="t('actions')"
            :disabled="busy"
          />
          <div v-if="actions[field.decisionId] === 'delete'" class="flex flex-wrap items-end gap-2">
            <UFormField :label="t('retirementConfirmation')">
              <UInput
                v-model="confirm[field.decisionId]"
                :placeholder="field.fieldKey"
                :disabled="busy"
              />
            </UFormField>
          </div>
          <div v-if="actions[field.decisionId] === 'transfer'" class="flex flex-wrap gap-2">
            <USelect
              v-model="targets[field.decisionId]"
              :items="
                field.targets.map((target) => ({
                  value: target.key,
                  label: target.title + ' (' + target.key + ')',
                }))
              "
              :placeholder="t('retirementTarget')"
              :aria-label="t('retirementTarget')"
              :disabled="busy"
            />
          </div>
          <UButton
            :color="actions[field.decisionId] === 'delete' ? 'error' : 'primary'"
            :disabled="busy || !ready(field)"
            @click="resolve(field)"
            >{{ t('apply') }}</UButton
          >
        </li>
      </ul>
    </template>
    <template #footer>
      <UButton color="neutral" variant="outline" :disabled="busy" @click="open = false">{{
        t('close')
      }}</UButton>
    </template>
  </UModal>
</template>
