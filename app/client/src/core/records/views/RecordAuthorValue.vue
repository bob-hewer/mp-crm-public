<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useViewActivity } from '@core/runtime/view-activity';
import UInput from '@nuxt/ui/components/Input.vue';
import ImageValue from '@core/fields/views/ImageValue.vue';
const props = defineProps<{ value: unknown; objectKey?: string; recordId?: string }>();
const records = requireInjection(recordsPort);
const active = useViewActivity();
const id = computed(() => (typeof props.value === 'string' ? props.value : ''));
const references = computed(() => [{ objectKey: 'User', recordId: id.value }]);
// Record authors have a bounded label projection independent of User card access.
const labels = useQuery({
  queryKey: computed(() =>
    props.objectKey && props.recordId
      ? ['records', 'authors', props.objectKey, props.recordId]
      : ['records', 'relation-labels', references.value],
  ),
  enabled: computed(() => active() && Boolean(id.value)),
  queryFn: async ({ signal }) => {
    if (props.objectKey && props.recordId) {
      const result = await records.authors(props.objectKey, props.recordId, signal);
      return Object.fromEntries(
        [result.createdBy, result.updatedBy]
          .filter((item) => item != null)
          .map((item) => [item.id, item]),
      );
    }
    const result = await records.labels('User', [id.value], signal);
    return Object.fromEntries(
      result.items.map((item) => [
        item.id,
        {
          ...item,
          readable: true,
          image: undefined as unknown,
          virtual: undefined as boolean | undefined,
          avatar: undefined as string | null | undefined,
        },
      ]),
    );
  },
  retry: false,
  staleTime: 60_000,
});
const author = computed(() => (labels.isError.value ? undefined : labels.data.value?.[id.value]));
const title = computed(() => author.value?.label);
</script>
<template>
  <UInput
    :model-value="title ?? ''"
    size="md"
    variant="none"
    readonly
    class="field-input-control"
    data-quiet="true"
    :ui="{ base: 'text-transparent' }"
  >
    <span class="relation-reference-label">
      <RouterLink
        v-if="title && author?.readable && !author.virtual"
        :to="{ name: 'user-detail', params: { userId: id } }"
        class="field-link inline-flex items-center gap-2 font-semibold text-primary"
        ><ImageValue :value="author.image" object-key="User" :title="title" /><span>{{
          title
        }}</span></RouterLink
      >
      <span v-else-if="title" class="inline-flex items-center gap-1.5 font-semibold"
        ><img
          v-if="author?.virtual && author.avatar === `/api/iam/integrations/${id}/avatar.svg`"
          :src="author.avatar"
          alt=""
          width="24"
          height="24"
          class="rounded-full"
        />{{ title }}</span
      >
      <span v-else></span>
    </span>
  </UInput>
</template>
