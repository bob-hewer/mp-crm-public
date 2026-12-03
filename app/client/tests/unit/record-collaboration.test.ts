// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useNotificationHistory } from '@core/shell/ui-state';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import RecordCollaboration from '@core/collaboration/RecordCollaboration.vue';
import { CollaborationApi, collaborationPort, type Comment } from '@core/collaboration/api';
import type { IHttpClient, RequestOptions, ResponseDecoder } from '@core/http/i-http-client';
import { richTextBlocksPort } from '@core/fields/rich-text-blocks';
import { recordsPort } from '@core/runtime/ports';
import { RecordsApi } from '@core/records/records-api';
import { object } from './fixtures';
import { ApiError } from '@core/http/errors';

beforeEach(() => setActivePinia(createPinia()));

vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/ChatMessage.vue', () => ({
  default: {
    props: ['id', 'role', 'parts', 'side', 'avatar'],
    template: '<article :data-side="side"><slot name="content" /><slot name="actions" /></article>',
  },
}));
vi.mock('@core/auth/use-session', async () => {
  const { ref } = await import('vue');
  return { useSession: () => ({ user: ref({ id: 'user' }) }) };
});
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="footer" /></div>',
  },
}));
vi.mock('@nuxt/ui/components/Editor.vue', () => ({
  default: defineComponent({
    props: ['modelValue', 'editable'],
    emits: ['update:modelValue'],
    setup(props, { emit }) {
      return () =>
        h('textarea', {
          value: JSON.stringify(props.modelValue),
          disabled: props.editable === false,
          onInput: (event: Event) =>
            emit('update:modelValue', {
              type: 'doc',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: (event.target as HTMLTextAreaElement).value }],
                },
              ],
            }),
        });
    },
  }),
}));
vi.mock('@nuxt/ui/components/EditorToolbar.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@nuxt/ui/components/EditorMentionMenu.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@core/collaboration/RecordFeed.vue', () => ({
  default: { template: '<div data-feed />' },
}));
vi.mock('@core/i18n/use-labels', async () => {
  const { ref } = await import('vue');
  return { useLabels: () => ({ locale: ref('ru'), t: (key: string) => key }) };
});

class TestHttp implements IHttpClient {
  readonly requests: { path: string; options?: RequestOptions }[] = [];
  readonly posts: unknown[] = [];
  failPost = false;
  readonly postError = new ApiError(
    503,
    'NETWORK_ERROR',
    'Connection lost',
    'comment-request',
    undefined,
    {
      humanCode: 'E601',
      title: 'Нет ответа от сервера',
      description: 'Retry the comment submission',
      severity: 'error',
    },
  );
  comments: Comment[] = [];
  olderComments: Comment[] = [];
  onOlder?: () => void;
  async request<T>(
    path: string,
    decoder: ResponseDecoder<T>,
    options?: RequestOptions,
  ): Promise<T> {
    this.requests.push({ path, options });
    if (path.endsWith('/comments') && options?.method === 'POST') {
      this.posts.push(options.body);
      if (this.failPost) throw this.postError;
      return decoder.parse({
        ...(options.body as Record<string, unknown>),
        authorId: 'user',
        createdAt: '2026-10-01T12:00:00Z',
      });
    }
    if (path.includes('/comments')) {
      if (path.includes('?cursor=')) this.onOlder?.();
      return decoder.parse({
        items: path.includes('?cursor=') ? this.olderComments : this.comments,
        authors: [
          { id: 'user', label: 'Local Admin' },
          { id: 'other', label: 'Другой автор' },
        ],
        nextCursor: !path.includes('?cursor=') && this.olderComments.length ? 'older' : null,
      });
    }
    if (path.includes('/attachments?')) return decoder.parse({ items: [], nextOffset: null });
    if (path.endsWith('/labels')) return decoder.parse({ items: [], total: 0 });
    throw new Error(`Unexpected request ${path}`);
  }
}
let wrapper: VueWrapper | undefined;
let client: QueryClient | undefined;
afterEach(() => {
  wrapper?.unmount();
  client?.clear();
});

async function setup(comments: Comment[] = [], olderComments: Comment[] = [], inlineTask = false) {
  const http = new TestHttp();
  http.comments = comments;
  http.olderComments = olderComments;
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:page', component: { template: '<div />' } }],
  });
  await router.push('/record');
  await router.isReady();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  wrapper = mount(RecordCollaboration, {
    props: {
      objectKey: inlineTask ? 'Task' : 'WorkItem',
      hideTabs: inlineTask,
      recordId: 'record-1',
      metadata: {
        ...object(),
        feedEnabled: true,
        actions: { read: true, read_feed: true, comment: true },
      },
    },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: client }]],
      provide: {
        [collaborationPort as symbol]: new CollaborationApi(http),
        [recordsPort as symbol]: new RecordsApi(http),
        [richTextBlocksPort as symbol]: { extensions: [], suggestions: [] },
      },
    },
  });
  return { http, view: wrapper, router, queryClient: client };
}
async function tab(view: VueWrapper, title: string) {
  const button = view.findAll('[role="tab"]').find((item) => item.text() === title);
  if (!button) throw new Error(`Missing tab ${title}`);
  await button.trigger('click');
  await flushPromises();
}

describe('record collaboration lifecycle', () => {
  it('slides toward the selected tab in both directions', async () => {
    const { view } = await setup();
    await tab(view, 'История');
    expect(view.get('transition-stub').attributes('name')).toBe('record-switch');
    await tab(view, 'Вложения');
    expect(view.get('transition-stub').attributes('name')).toBe('record-switch');
    await tab(view, 'Комментарии');
    expect(view.get('transition-stub').attributes('name')).toBe('record-switch-back');
    await tab(view, 'Вложения');
    await tab(view, 'История');
    expect(view.get('transition-stub').attributes('name')).toBe('record-switch-back');
  });
  it('collapses the inline task composer outside focus while preserving the draft', async () => {
    const { view } = await setup([], [], true);
    await flushPromises();
    const form = view.get('form');
    const input = form.get('textarea');
    const submit = form.get('button[type="submit"]');
    expect(submit.element.parentElement?.style.display).toBe('none');
    await input.trigger('focusin');
    expect(submit.element.parentElement?.style.display).not.toBe('none');
    await input.setValue('Draft');
    await input.trigger('focusout', { relatedTarget: submit.element });
    expect(submit.element.parentElement?.style.display).not.toBe('none');
    await submit.trigger('focusout');
    expect(submit.element.parentElement?.style.display).toBe('none');
    expect((input.element as HTMLTextAreaElement).value).toContain('Draft');
  });
  it('uses chat bubbles for human authors and preserves reply and composer across tab changes', async () => {
    const message: Comment = {
      id: '12345678-1234-4234-8234-123456789abc',
      authorId: 'other',
      createdAt: '2026-10-01T12:00:00Z',
      body: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Reply here' }] }],
      },
      replyTo: null,
      attachments: [],
    };
    const { http, view } = await setup([
      { ...message, id: '12345678-1234-4234-8234-123456789abd', authorId: 'user' },
      message,
    ]);
    await flushPromises();
    expect(view.findAll('article').map((item) => item.attributes('data-side'))).toEqual([
      'left',
      'right',
    ]);
    expect(view.findAll('article').map((item) => item.get('strong').text())).toEqual([
      'Другой автор',
      'Local Admin',
    ]);
    expect(view.findAll('textarea:not([disabled])')).toHaveLength(1);
    await view.get(`#comment-${message.id} button`).trigger('click');
    await view.get('form textarea').setValue('Pending reply');
    await tab(view, 'История');
    await tab(view, 'Комментарии');
    expect(view.get('form').text()).toContain('Ответ Другой автор');
    expect((view.get('form textarea').element as HTMLTextAreaElement).value).toContain(
      'Pending reply',
    );
    await view.get('form').trigger('submit');
    await flushPromises();
    expect(http.posts[0]).toMatchObject({ replyTo: message.id });
  });

  it('loads an old reply target without replacing the pending message and keeps the reading anchor', async () => {
    const oldId = '12345678-1234-4234-8234-123456789abc';
    const message: Comment = {
      id: '12345678-1234-4234-8234-123456789abd',
      authorId: 'user',
      createdAt: '2026-10-01T12:00:00Z',
      body: { type: 'doc', content: [] },
      replyTo: oldId,
      attachments: [],
    };
    const { http, view } = await setup(
      [message],
      [{ ...message, id: oldId, authorId: 'other', replyTo: null }],
    );
    await flushPromises();
    await view.get('form textarea').setValue('Keep draft');
    const viewport = view.get('.record-comments-chat__messages').element as HTMLElement;
    let height = 600;
    Object.defineProperties(viewport, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 200 },
    });
    viewport.scrollTop = 80;
    await view.get('.record-comments-chat__messages').trigger('scroll');
    http.onOlder = () => {
      height = 800;
    };
    await view.get(`#comment-${message.id} a`).trigger('click');
    await flushPromises();
    expect(viewport.scrollTop).toBe(280);
    expect(http.requests.some((request) => request.path.endsWith('/comments?cursor=older'))).toBe(
      true,
    );
    expect(view.find(`#comment-${oldId}`).exists()).toBe(true);
    await view.get(`#comment-${message.id} a`).trigger('click');
    await flushPromises();
    expect((view.get('form textarea').element as HTMLTextAreaElement).value).toContain(
      'Keep draft',
    );
    expect(http.posts).toHaveLength(0);
  });
  it('loads tabs lazily and preserves the comment draft when changing tabs', async () => {
    const { http, view } = await setup();
    await flushPromises();
    expect(view.find('textarea').exists()).toBe(true);
    expect(view.find('[data-feed]').exists()).toBe(false);
    expect(http.requests.filter((item) => item.path.includes('/comments'))).toHaveLength(1);
    await tab(view, 'История');
    expect(view.find('[data-feed]').exists()).toBe(true);
    await tab(view, 'Комментарии');
    await view.get('textarea').setValue('Unsent draft');
    const content = (view.get('textarea').element as HTMLTextAreaElement).value;
    expect(http.requests.filter((item) => item.path.includes('/comments'))).toHaveLength(2);
    expect(http.requests.some((item) => item.path.includes('/attachments?'))).toBe(false);
    await tab(view, 'Вложения');
    expect(http.requests.filter((item) => item.path.includes('/attachments?'))).toHaveLength(1);
    await tab(view, 'Комментарии');
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe(content);
    await view.setProps({ recordId: 'record-2' });
    await flushPromises();
    await tab(view, 'Комментарии');
    expect((view.get('textarea').element as HTMLTextAreaElement).value).not.toContain(
      'Unsent draft',
    );
  });

  it('retains the draft and idempotency key for identical failed retries, with a new key after edits', async () => {
    const { http, view } = await setup();
    http.failPost = true;
    await tab(view, 'Комментарии');
    await view.get('textarea').setValue('First message');
    await view.get('form').trigger('submit');
    await flushPromises();
    expect(useNotificationHistory().entries.at(0)).toMatchObject({
      correlationId: 'comment-request',
      humanCode: 'E601',
      title: 'Нет ответа от сервера',
      description:
        'Результат операции неизвестен. Проверьте соединение и состояние записи перед повтором.',
    });
    expect(view.find('[role="alert"]').exists()).toBe(false);
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toContain('First message');
    const failed = useNotificationHistory().entries.at(0);
    expect(failed?.retry).toBeTypeOf('function');
    expect(failed?.retryAvailable?.()).toBe(true);
    await failed?.retry?.();
    await flushPromises();
    expect(http.posts[1]).toEqual(http.posts[0]);
    await view.get('textarea').setValue('Edited message');
    await view.get('form').trigger('submit');
    await flushPromises();
    expect(http.posts[2]).not.toEqual(http.posts[1]);
    expect((http.posts[2] as { id: string }).id).not.toBe((http.posts[1] as { id: string }).id);
  });
  it('suspends inactive tabs during live invalidation and refreshes on activation', async () => {
    const { http, view, queryClient } = await setup();
    await tab(view, 'Комментарии');
    await tab(view, 'Вложения');
    http.requests.length = 0;
    await queryClient.invalidateQueries({ queryKey: ['records', 'WorkItem', 'record-1'] });
    await flushPromises();
    expect(http.requests.filter((item) => item.path.endsWith('/comments'))).toHaveLength(0);
    expect(http.requests.filter((item) => item.path.includes('/attachments?'))).toHaveLength(1);
    await tab(view, 'Комментарии');
    expect(http.requests.filter((item) => item.path.endsWith('/comments'))).toHaveLength(1);
  });
  it('protects a comment draft when leaving from another tab and saves it before navigation', async () => {
    const { http, view, router } = await setup();
    await tab(view, 'Комментарии');
    await view.get('textarea').setValue('Pending comment');
    await tab(view, 'Вложения');
    const cancelled = router.push('/other');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/record');
    const dialog = view.get('[role="dialog"]');
    await dialog.findAll('button')[2]?.trigger('click');
    await cancelled;
    await tab(view, 'Комментарии');
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toContain(
      'Pending comment',
    );
    http.failPost = true;
    const failed = router.push('/other');
    await flushPromises();
    await view.get('[role="dialog"]').findAll('button')[0]?.trigger('click');
    await failed;
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/record');
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toContain(
      'Pending comment',
    );
    http.failPost = false;
    await tab(view, 'Вложения');
    const saved = router.push('/other');
    await flushPromises();
    await view.get('[role="dialog"]').findAll('button')[0]?.trigger('click');
    await saved;
    await flushPromises();
    expect(http.posts).toHaveLength(2);
    expect(http.posts[0]).toEqual(http.posts[1]);
    expect(router.currentRoute.value.path).toBe('/other');
  });
});
