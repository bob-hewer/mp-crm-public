<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useViewActivity } from '@core/runtime/view-activity';
import UInput from '@nuxt/ui/components/Input.vue';
import ULink from '@nuxt/ui/components/Link.vue';
import UUser from '@nuxt/ui/components/User.vue';
import ImageValue from '@core/fields/views/ImageValue.vue';
import { fieldFocusClasses, type FieldSize } from '@core/fields/field-theme';
const props = withDefaults(
  defineProps<{ value: unknown; objectKey?: string; recordId?: string; size?: FieldSize }>(),
  { size: 'sm' },
);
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
const readable = computed(() => author.value?.readable && !author.value.virtual);
const integrationAvatar = computed(() => {
  const item = author.value;
  return item?.virtual && item.avatar === `/api/iam/integrations/${id.value}/avatar.svg`
    ? item.avatar
    : undefined;
});
</script>
<template>
  <ULink
    v-if="title && readable"
    :to="{ name: 'user-detail', params: { userId: id } }"
    class="field-link flex w-fit min-w-0 max-w-full text-primary"
    raw
  >
    <UUser :name="title" :size="size" :ui="{ wrapper: 'min-w-0', name: 'truncate text-inherit' }">
      <template #avatar>
        <ImageValue
          :reference-size="size"
          :value="author?.image"
          object-key="User"
          :title="title"
          aria-hidden="true"
        />
      </template>
    </UUser>
  </ULink>
  <UUser
    v-else-if="title && integrationAvatar"
    :name="title"
    :avatar="{ src: integrationAvatar, as: { img: 'img' } }"
    :size="size"
    :ui="{ wrapper: 'min-w-0', name: 'truncate' }"
  />
  <UInput
    v-else
    :model-value="title ?? ''"
    :size="size"
    variant="none"
    disabled
    class="w-full min-w-0"
    :aria-label="title"
    :ui="{ base: fieldFocusClasses.dormant }"
  />
</template>
