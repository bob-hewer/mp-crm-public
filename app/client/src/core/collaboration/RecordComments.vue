<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import RecordSectionSummary from '@core/records/views/RecordSectionSummary.vue';
import { computed, nextTick, ref, watch } from 'vue';
import { useInfiniteQuery, useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UChatMessage from '@nuxt/ui/components/ChatMessage.vue';
import UEditor from '@nuxt/ui/components/Editor.vue';
import UEditorToolbar from '@nuxt/ui/components/EditorToolbar.vue';
import UEditorMentionMenu from '@nuxt/ui/components/EditorMentionMenu.vue';
import type { JSONContent } from '@tiptap/core';
import type { EditorToolbarItem } from '@nuxt/ui';
import { richTextBlocksPort } from '@core/fields/rich-text-blocks';
import { collaborationPort, type Attachment, type Comment } from './api';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import FileUpload from './FileUpload.vue';
import AttachmentLinks from './AttachmentLinks.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useActiveCollaborationTab } from './use-active-tab';
import { useSession } from '@core/auth/use-session';
const uiText = useUiText();
const props = defineProps<{
  objectKey: string;
  recordId: string;
  compact?: boolean;
  canComment: boolean;
  canAttach: boolean;
}>();
const emit = defineEmits<{ dirty: [value: boolean]; busy: [value: boolean] }>();
const api = requireInjection(collaborationPort);
const blocks = requireInjection(richTextBlocksPort);
const records = requireInjection(recordsPort);
const labels = useLabels();
const active = useActiveCollaborationTab();
const { user } = useSession();
const query = useInfiniteQuery({
  queryKey: computed(() => ['records', props.objectKey, props.recordId, 'comments']),
  initialPageParam: undefined as string | undefined,
  queryFn: ({ pageParam, signal }) =>
    api.comments(props.objectKey, props.recordId, pageParam, signal),
  getNextPageParam: (last) => last.nextCursor ?? undefined,
  enabled: active,
});
const comments = computed(
  () => query.data.value?.pages.flatMap((page) => page.items).reverse() ?? [],
);
const viewport = ref<HTMLElement>();
const nearEnd = ref(true);
let fetchingOlder = false;
function reading() {
  const element = viewport.value;
  if (element) nearEnd.value = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
}
watch(comments, async () => {
  await nextTick();
  if (nearEnd.value && !fetchingOlder && viewport.value)
    viewport.value.scrollTop = viewport.value.scrollHeight;
});
async function older() {
  const element = viewport.value;
  if (!element || !query.hasNextPage.value) return;
  if (query.isFetchingNextPage.value) {
    await query.fetchNextPage({ cancelRefetch: false });
    return;
  }
  const top = element.scrollTop;
  const height = element.scrollHeight;
  fetchingOlder = true;
  try {
    await query.fetchNextPage();
    await nextTick();
    element.scrollTop = top + element.scrollHeight - height;
  } finally {
    fetchingOlder = false;
  }
}
const jumping = ref(false);
async function jump(id: string) {
  if (jumping.value) return;
  jumping.value = true;
  try {
    while (!comments.value.some((comment) => comment.id === id) && query.hasNextPage.value) {
      await older();
      if (query.error.value) break;
    }
    await nextTick();
    const target = viewport.value?.querySelector<HTMLElement>(`[id="comment-${CSS.escape(id)}"]`);
    if (target && viewport.value) {
      viewport.value.scrollTop +=
        target.getBoundingClientRect().top - viewport.value.getBoundingClientRect().top;
      target.focus({ preventScroll: true });
      reading();
    } else error.value = translateUi('collaborationTheMessageIsUnavailableOrHasBeen');
  } finally {
    jumping.value = false;
  }
}
const authors = computed(
  () =>
    new Map(
      query.data.value?.pages
        .flatMap((page) => page.authors)
        .map((author) => [author.id, author.label]),
    ),
);
const composer = ref<HTMLFormElement>();
const focused = ref(false);
const sectionOpen = ref(true);
const formatOpen = ref(false);
async function focusComments() {
  sectionOpen.value = true;
  await nextTick();
  const target =
    composer.value?.querySelector<HTMLElement>('[contenteditable="true"]') ?? viewport.value;
  target?.focus();
}
const expanded = computed(() => !props.compact || focused.value);
function blurComposer(event: FocusEvent) {
  const next = event.relatedTarget;
  if (next instanceof Node && composer.value?.contains(next)) return;
  focused.value = false;
  formatOpen.value = false;
}
function replyTo(comment: Comment) {
  reply.value = comment;
  composer.value?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
}
const body = ref<JSONContent>({ type: 'doc', content: [] });
const reply = ref<Comment>();
const files = ref<Attachment[]>([]);
const busy = ref(false);
const uploading = ref(false);
const error = ref<unknown>('');
function hasContent(node: JSONContent): boolean {
  return Boolean(node.text?.length || node.type === 'mention' || node.content?.some(hasContent));
}
const dirty = computed(
  () => hasContent(body.value) || files.value.length > 0 || Boolean(reply.value),
);
watch(dirty, (value) => emit('dirty', value), { immediate: true });
watch(
  () => busy.value || uploading.value,
  (value) => emit('busy', value),
  { immediate: true },
);
const canSend = computed(
  () =>
    props.canComment &&
    !busy.value &&
    !uploading.value &&
    (hasContent(body.value) || files.value.length > 0),
);
function editorKey(_view: unknown, event: KeyboardEvent) {
  if (
    event.key !== 'Enter' ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.defaultPrevented
  )
    return false;
  event.preventDefault();
  if (!event.repeat && canSend.value) void send();
  return true;
}
defineExpose({ send, focusComments });
let retry:
  | { id: string; body: Record<string, unknown>; replyTo: string | null; attachments: string[] }
  | undefined;
const mentionSearch = ref('');
const users = useQuery({
  queryKey: computed(() => ['records', 'User', 'mention-candidates', mentionSearch.value]),
  enabled: computed(() => active.value && props.canComment),
  queryFn: ({ signal }) => records.searchLabels('User', mentionSearch.value, 0, signal),
});
const mentions = computed(
  () =>
    users.data.value?.items.map((item) => ({ label: item.label, id: item.id, value: item.id })) ??
    [],
);
const toolbar = computed<EditorToolbarItem[]>(() => [
  { kind: 'mark', mark: 'bold', icon: 'i-tabler-bold', 'aria-label': uiText('taskMarkdownBold') },
  {
    kind: 'mark',
    mark: 'italic',
    icon: 'i-tabler-italic',
    'aria-label': uiText('taskMarkdownItalic'),
  },
  {
    kind: 'mark',
    mark: 'strike',
    icon: 'i-tabler-strikethrough',
    'aria-label': uiText('taskMarkdownStrike'),
  },
  { kind: 'mark', mark: 'code', icon: 'i-tabler-code', 'aria-label': uiText('taskMarkdownCode') },
  { kind: 'link', icon: 'i-tabler-link', 'aria-label': uiText('taskMarkdownLink') },
]);
watch(
  () => [props.objectKey, props.recordId],
  () => {
    body.value = { type: 'doc', content: [] };
    files.value = [];
    reply.value = undefined;
    retry = undefined;
    sectionOpen.value = true;
    formatOpen.value = false;
  },
);
async function send(): Promise<boolean> {
  if (!canSend.value) return false;
  busy.value = true;
  error.value = '';
  const draft = {
    body: JSON.parse(JSON.stringify(body.value)) as Record<string, unknown>,
    replyTo: reply.value?.id ?? null,
    attachments: files.value.map((file) => file.id),
  };
  if (!retry || JSON.stringify({ ...retry, id: undefined }) !== JSON.stringify(draft))
    retry = { id: crypto.randomUUID(), ...draft };
  try {
    await api.post(props.objectKey, props.recordId, retry);
    body.value = { type: 'doc', content: [] };
    files.value = [];
    reply.value = undefined;
    retry = undefined;
    await query.refetch();
    return true;
  } catch (cause) {
    error.value = cause;
    return false;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <div class="record-comments-chat">
    <RecordSectionSummary
      v-if="compact"
      :expanded="sectionOpen"
      @mousedown.prevent
      @click="sectionOpen = !sectionOpen"
      >{{ uiText('comment') }}</RecordSectionSummary
    >
    <div
      v-show="!compact || sectionOpen"
      ref="viewport"
      tabindex="-1"
      class="record-comments-chat__messages"
      @scroll.passive="reading"
    >
      <ErrorState v-if="query.error.value" :error="query.error.value" @retry="query.refetch()" />
      <UButton
        v-if="query.hasNextPage.value"
        variant="outline"
        color="neutral"
        :loading="query.isFetchingNextPage.value"
        @click="older"
        >{{ uiText('collaborationEarlierMessages') }}</UButton
      >
      <p
        v-if="!comments.length && !query.isPending.value && (!compact || !canComment)"
        class="text-muted"
      >
        {{ uiText('collaborationNoCommentsYet') }}
      </p>
      <div
        v-for="comment in comments"
        :key="comment.id"
        class="record-comments-chat__message"
        :id="`comment-${comment.id}`"
        tabindex="-1"
      >
        <UChatMessage
          :id="comment.id"
          role="user"
          :parts="[]"
          variant="soft"
          :color="comment.authorId === user?.id ? 'primary' : 'neutral'"
          :side="comment.authorId === user?.id ? 'right' : 'left'"
          :avatar="{
            text: (authors.get(comment.authorId) ?? uiText('user'))
              .split(/\s+/)
              .slice(0, 2)
              .map((part) => part[0])
              .join('')
              .toLocaleUpperCase(labels.locale.value),
            alt: authors.get(comment.authorId) ?? uiText('user'),
          }"
          :ui="{
            root: 'gap-1',
            container: 'min-w-0 max-w-[95%]',
            body: 'min-w-0 max-w-[calc(100%-2.5rem)]',
            content: 'min-w-0 text-sm text-default space-y-1',
            actions: '[@media(hover:hover)]:opacity-100 group-focus-within/message:opacity-100',
          }"
        >
          <template #content>
            <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
              <strong>{{ authors.get(comment.authorId) ?? uiText('user') }}</strong>
              <time class="text-muted" :datetime="comment.createdAt">{{
                new Date(comment.createdAt).toLocaleString(labels.locale.value)
              }}</time>
            </div>
            <a
              v-if="comment.replyTo"
              :href="`#comment-${comment.replyTo}`"
              class="block text-xs text-primary"
              @click.prevent="jump(comment.replyTo)"
              >{{ uiText('collaborationReplyToMessage') }}</a
            >
            <UEditor
              :model-value="comment.body as JSONContent"
              content-type="json"
              class="rich-text-document record-comment-body"
              :editable="false"
              :image="false"
              :extensions="blocks.extensions"
              :starter-kit="{ link: { openOnClick: true } }"
              :ui="{ base: 'py-2 px-0 sm:px-0 min-h-0 min-w-0 break-words' }"
            />
            <AttachmentLinks :object-key="objectKey" :ids="comment.attachments" />
          </template>
          <template v-if="canComment" #actions>
            <UButton
              icon="i-tabler-arrow-back-up"
              variant="ghost"
              color="neutral"
              size="xs"
              @click="replyTo(comment)"
              >{{ uiText('collaborationReply') }}</UButton
            >
          </template>
        </UChatMessage>
      </div>
    </div>
    <form
      v-if="canComment"
      v-show="!compact || sectionOpen"
      ref="composer"
      :class="{ 'record-comments-chat__composer--collapsed': !expanded }"
      @focusin="focused = true"
      @focusout="blurComposer"
      class="record-comments-chat__composer grid gap-1 rounded-lg bg-elevated/50 px-2 py-1 focus-within:ring-1 focus-within:ring-inset focus-within:ring-primary/60"
      @submit.prevent="send"
    >
      <div
        v-if="reply"
        v-show="expanded"
        class="flex items-center justify-between rounded bg-elevated p-2 text-sm"
      >
        {{ uiText('collaborationReplyHelp') }}
        {{ authors.get(reply.authorId) ?? uiText('collaborationUser') }}
        <UButton
          icon="i-tabler-x"
          :aria-label="uiText('collaborationCancelReply')"
          variant="ghost"
          @click="reply = undefined"
        />
      </div>
      <UEditor
        v-slot="{ editor }"
        v-model="body"
        content-type="json"
        :editor-props="{
          handleKeyDown: editorKey,
          attributes: {
            role: 'textbox',
            'aria-multiline': 'true',
            'aria-label': uiText('collaborationRecordComment'),
          },
        }"
        :image="false"
        :extensions="blocks.extensions"
        :editable="!busy"
        :placeholder="
          compact ? uiText('collaborationComment') : uiText('collaborationMessageToMention')
        "
        :ui="{ base: 'min-h-6 p-0 sm:p-0' }"
      >
        <UEditorToolbar v-if="editor && expanded && formatOpen" :editor="editor" :items="toolbar" />
        <UEditorMentionMenu
          v-if="editor"
          :editor="editor"
          :items="mentions"
          @update:search-term="mentionSearch = $event"
        />
      </UEditor>
      <div
        v-for="file in files"
        v-show="expanded"
        :key="file.id"
        class="flex items-center gap-2 text-sm"
      >
        {{ file.filename
        }}<UButton
          icon="i-tabler-x"
          :aria-label="uiText('collaborationRemoveAttachment')"
          variant="ghost"
          @click="files = files.filter((item) => item.id !== file.id)"
        />
      </div>
      <div v-show="expanded" class="flex items-center gap-1">
        <FileUpload
          v-if="canAttach"
          icon-only
          compact
          :object-key="objectKey"
          :record-id="recordId"
          :disabled="busy"
          @uploaded="files.push($event)"
          @busy="uploading = $event"
        />
        <UButton
          type="button"
          icon="i-tabler-text-size"
          :aria-label="uiText('collaborationFormatting')"
          :aria-pressed="formatOpen"
          size="xs"
          variant="ghost"
          color="neutral"
          @click="formatOpen = !formatOpen"
        />
        <UButton
          type="submit"
          class="ms-auto"
          size="xs"
          variant="soft"
          icon="i-tabler-send"
          :aria-label="uiText('collaborationSend')"
          :disabled="!canSend"
          :loading="busy"
        />
      </div>
      <ErrorState v-if="error" :error="error" @retry="send" />
    </form>
  </div>
</template>

<style scoped>
.record-comments-chat__composer :deep(.tiptap),
.record-comment-body :deep(.tiptap) {
  line-height: 1.35;
  padding-block: 0;
}
.record-comments-chat__composer :deep(.tiptap p),
.record-comment-body :deep(.tiptap p) {
  margin-block: 0;
}
.record-comments-chat__composer :deep(.tiptap) {
  min-height: 1.5rem;
  max-height: 6rem;
  overflow-y: auto;
}

.record-comments-chat__composer--collapsed :deep(.tiptap) {
  min-height: 1.5rem;
  max-height: 1.5rem;
  line-height: 1.5rem;
  overflow: hidden;
  padding-block: 0;
  display: grid;
  align-content: center;
}
</style>
