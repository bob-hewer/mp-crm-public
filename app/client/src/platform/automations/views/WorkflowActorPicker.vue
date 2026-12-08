<script setup lang="ts">
import FieldSegments from '@core/ui/FieldSegments.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useQuery } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import type { RecordEnvelope } from '@core/records/contracts';
import { useSession } from '@core/auth/use-session';
import { workflowActorsPort } from '../ports';
const uiText = useUiText();
const props = defineProps<{ modelValue?: string; invalid?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const api = requireInjection(workflowActorsPort);
const session = useSession();
const offset = ref(0);
const users = useQuery({
  queryKey: computed(() => ['workflow-actors', offset.value]),
  queryFn: ({ signal }) => api.list(offset.value, signal),
});
const current = useQuery({
  queryKey: computed(() => ['workflow-actor', props.modelValue]),
  enabled: computed(() => !!props.modelValue),
  queryFn: ({ signal }) => api.get(props.modelValue ?? '', signal),
});
function label(user: RecordEnvelope) {
  return String(user.values['displayName'] ?? user.values['email'] ?? user.id);
}
const options = computed(() => {
  const items = new Map(
    (users.data.value ?? [])
      .filter((user) => !user.deletedAt && !user.values['blockedAt'])
      .map((user) => [user.id, user]),
  );
  if (current.data.value) items.set(current.data.value.id, current.data.value);
  return [...items.values()];
});
</script>
<template>
  <div>
    <FieldSegments :ungrouped="!$slots.fx" :invalid="invalid">
      <USelectMenu
        :model-value="modelValue"
        :items="
          options.map((user) => ({
            value: user.id,
            label: label(user),
            disabled: !!user.deletedAt || !!user.values['blockedAt'],
          }))
        "
        value-key="value"
        :aria-label="uiText('user')"
        class="w-full"
        :placeholder="uiText('filtersSelectAUser')"
        @update:model-value="emit('update:modelValue', String($event))" />
      <template v-if="$slots.fx" #fx><slot name="fx" /></template
    ></FieldSegments>
    <div class="mt-1 flex gap-3 text-xs">
      <slot name="actions" />
      <UButton
        color="neutral"
        variant="link"
        size="xs"
        v-if="session.user.value"
        type="button"
        @click="emit('update:modelValue', session.user.value.id)"
      >
        {{ uiText('automationsAssignToMe') }}</UButton
      ><UButton
        v-if="offset"
        color="neutral"
        variant="link"
        size="xs"
        type="button"
        @click="offset -= 50"
        >{{ uiText('back') }}</UButton
      ><UButton
        v-if="users.data.value?.length === 50"
        color="neutral"
        variant="link"
        size="xs"
        type="button"
        @click="offset += 50"
      >
        {{ uiText('filtersMoreUsers') }}
      </UButton>
    </div>
    <ErrorState v-if="users.error.value" :error="users.error.value" @retry="users.refetch()" />
    <ErrorState
      v-if="current.error.value"
      :error="current.error.value"
      @retry="current.refetch()"
    />
  </div>
</template>
