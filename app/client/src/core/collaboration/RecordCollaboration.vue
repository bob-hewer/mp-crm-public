<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, nextTick, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import RecordFeed from './RecordFeed.vue';
import RecordComments from './RecordComments.vue';
import RecordAttachments from './RecordAttachments.vue';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import { sameRecordProjection } from '@core/routing/routes';
import { provide } from 'vue';
import { useViewActivity, viewActivity } from '@core/runtime/view-activity';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    objectKey: string;
    recordId: string;
    metadata: ObjectDescriptor;
    active?: boolean;
    tab?: string;
    hideTabs?: boolean;
  }>(),
  { active: true },
);
const parentActive = useViewActivity();
provide(viewActivity, () => parentActive() && props.active);
const feed = computed(() => props.metadata.feedEnabled && props.metadata.actions['read_feed']);
const currentTab = ref('comments');
const slideDirection = ref('record-switch');
watch(
  currentTab,
  (value, previous) => {
    const order = ['comments', 'feed', 'attachments'];
    slideDirection.value =
      order.indexOf(value) < order.indexOf(previous) ? 'record-switch-back' : 'record-switch';
  },
  { flush: 'sync' },
);
watch(
  () => props.tab,
  (value) => {
    if (value && ['comments', 'feed', 'attachments'].includes(value)) currentTab.value = value;
  },
  { immediate: true },
);
const commentDraft = ref(false);
const commentBusy = ref(false);
const comments = ref<InstanceType<typeof RecordComments>>();
const leaving = useUnsavedChanges({
  dirty: () => commentDraft.value,
  busy: () => commentBusy.value,
  save: async () => {
    currentTab.value = 'comments';
    await nextTick();
    return (await comments.value?.send()) ?? false;
  },
  sameSession: sameRecordProjection,
});
defineExpose({
  requestLeave: leaving.requestLeave,
  focusComments: () => comments.value?.focusComments(),
});
watch(
  () => [props.objectKey, props.recordId],
  () => {
    currentTab.value = 'comments';
    commentDraft.value = false;
    commentBusy.value = false;
  },
);
watch(feed, (allowed) => {
  if (!allowed && currentTab.value === 'feed') currentTab.value = 'comments';
});
</script>
<template>
  <section class="record-collaboration">
    <div
      v-if="!hideTabs"
      class="mb-3 flex gap-1"
      role="tablist"
      :aria-label="uiText('collaborationRecordDiscussion')"
    >
      <UButton
        role="tab"
        :aria-selected="currentTab === 'comments'"
        :variant="currentTab === 'comments' ? 'soft' : 'ghost'"
        color="neutral"
        icon="i-tabler-messages"
        @click="currentTab = 'comments'"
        >{{ uiText('comment') }}</UButton
      >
      <UButton
        v-if="feed"
        role="tab"
        :aria-selected="currentTab === 'feed'"
        :variant="currentTab === 'feed' ? 'soft' : 'ghost'"
        color="neutral"
        icon="i-tabler-history"
        @click="currentTab = 'feed'"
        >{{ uiText('collaborationHistory') }}</UButton
      >
      <UButton
        role="tab"
        :aria-selected="currentTab === 'attachments'"
        :variant="currentTab === 'attachments' ? 'soft' : 'ghost'"
        color="neutral"
        icon="i-tabler-paperclip"
        @click="currentTab = 'attachments'"
        >{{ uiText('attachments') }}</UButton
      >
    </div>
    <div role="tabpanel">
      <Transition :name="slideDirection">
        <KeepAlive :key="`${objectKey}:${recordId}`">
          <RecordFeed
            class="record-collaboration__page"
            v-if="currentTab === 'feed' && feed"
            :object-key="objectKey"
            :record-id="recordId"
            :metadata="metadata"
          />
          <RecordComments
            class="record-collaboration__page record-collaboration__page--comments"
            v-else-if="currentTab === 'comments'"
            ref="comments"
            :object-key="objectKey"
            :record-id="recordId"
            :compact="hideTabs"
            :can-comment="metadata.actions['comment'] === true"
            :can-attach="metadata.actions['attach'] === true"
            @dirty="commentDraft = $event"
            @busy="commentBusy = $event"
          />
          <RecordAttachments
            class="record-collaboration__page"
            v-else
            :object-key="objectKey"
            :record-id="recordId"
            :can-attach="metadata.actions['attach'] === true"
          />
        </KeepAlive>
      </Transition>
    </div>
    <UnsavedChangesDialog
      :open="leaving.open.value"
      :busy="leaving.saving.value || commentBusy"
      :title="uiText('collaborationYouHaveAnUnsentCommentSendIt')"
      @save="leaving.saveAndLeave"
      @discard="leaving.discard"
      @cancel="leaving.cancel"
    />
  </section>
</template>
<style scoped>
.record-collaboration > [role='tabpanel'] {
  position: relative;
  overflow: clip;
}
.record-collaboration__page {
  height: 100%;
  overflow: auto;
  align-content: start;
}
.record-collaboration__page--comments {
  overflow: hidden;
}
</style>
