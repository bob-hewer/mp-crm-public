// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import RecordWorkspaceSkeleton from '@core/records/views/RecordWorkspaceSkeleton.vue';
import type { LayoutDocument } from '@core/layouts/contracts';
import { FieldRegistry } from '@core/fields/registry';
import { TextHandler } from '@core/fields/handlers/text-handler';
import { recordDetailPresentationLayout } from '@core/records/record-detail-layout';
import { cardTitleLayout } from '@core/layouts/widget-layout';
import { field, object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, field: (_object: string, key: string) => key }),
}));

it.each(['full', 'compact', 'mobile'] as const)(
  'renders the published main block and image mode through the actual %s layout',
  async (presentation) => {
    const metadata = object([
      field(),
      field('owner'),
      field('status'),
      field('unused'),
      field('cover', 'image', { config: { mode: 'cover' } }),
    ]);
    const layout: LayoutDocument = {
      formatVersion: 4,
      entity: metadata.key,
      kind: 'detail',
      startTab: 'details',
      main: {
        id: 'summary',
        kind: 'group',
        x: 0,
        y: 0,
        width: 12,
        height: 1,
        children: [
          {
            id: 'title',
            kind: 'field',
            field: metadata.titleField!,
            x: 0,
            y: 0,
            width: 12,
            height: 0.5,
          },
          { id: 'owner', kind: 'field', field: 'owner', x: 0, y: 1, width: 12, height: 0.5 },
        ],
      },
      tabs: [
        {
          id: 'details',
          widgets: [
            { id: 'status', kind: 'field', field: 'status', x: 0, y: 0, width: 4, height: 1 },
          ],
        },
      ],
    };
    const wrapper = mount(RecordWorkspaceSkeleton, {
      props: {
        objectKey: metadata.key,
        metadata,
        layout: recordDetailPresentationLayout(cardTitleLayout(layout, metadata.titleField)),
        presentation,
      },
      global: {
        stubs: {
          RecordCardHeader: true,
          WidgetSurface: {
            template:
              '<div class="widget-surface"><div class="widget-surface__content"><slot :expanded="false"/></div></div>',
          },
        },
      },
    });
    await nextTick();
    expect(wrapper.get('.record-card-left [data-skeleton-field="owner"]').text()).toBe('owner');
    expect(wrapper.get('[data-card-section="details"]').attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('[data-skeleton-field="status"]').exists()).toBe(false);
    expect(wrapper.find('[data-skeleton-field="unused"]').exists()).toBe(false);
    expect(wrapper.get('.record-image-field .record-image').classes()).toContain(
      'record-image--cover',
    );
    expect(wrapper.find('[data-skeleton-field="name"]').exists()).toBe(false);
    expect(
      wrapper.find('.record-main-details .record-workspace-heading .record-title-field').exists(),
    ).toBe(true);
    expect(wrapper.get('[data-skeleton-field="owner"]').classes()).toContain('record-field-shell');
    // Exercise the actual CSS visibility/geometry selectors: a skeleton without
    // the ready image wrapper silently loses its entire main image column.
    const recordStyles = readFileSync(resolve('client/src/styles/records.css'), 'utf8');
    const hiddenImage = recordStyles
      .match(/([^{}]+)\{\s*display:\s*none\s*!important;\s*\}/g)
      ?.find((rule) => rule.includes('.record-main-image:not(:has(.record-image-field))'));
    expect(hiddenImage).toBeDefined();
    expect(
      wrapper.get('.record-main-image').element.matches(hiddenImage!.split('{')[0]!.trim()),
    ).toBe(false);
    if (presentation === 'full') {
      const sharedImageGeometry = recordStyles
        .match(
          /([^{}]+)\{\s*width:\s*var\(--summary-image-size\);\s*height:\s*var\(--summary-image-size\);\s*font-size:\s*48px;\s*\}/,
        )?.[1]
        ?.trim();
      expect(sharedImageGeometry).toBeDefined();
      expect(wrapper.get('.record-skeleton-image').element.matches(sharedImageGeometry!)).toBe(
        true,
      );
    }
    expect(wrapper.find('loading-state-stub').exists()).toBe(false);
    wrapper.unmount();
  },
);

it('keeps cold panel controls available while structural metadata arrives and hides unreadable image metadata', () => {
  const metadata = object([field('avatar', 'image', { api: { read: false, write: false } })]);
  const wrapper = mount(RecordWorkspaceSkeleton, {
    props: { objectKey: metadata.key, metadata, presentation: 'compact' },
    global: {
      stubs: {
        LoadingState: true,
        RecordCardHeader: {
          emits: ['close'],
          template: '<button @click="$emit(\'close\')">Закрыть</button>',
        },
      },
    },
  });
  expect(wrapper.find('.record-skeleton-title').exists()).toBe(true);
  expect(wrapper.find('.record-skeleton-image').exists()).toBe(false);
  expect(wrapper.find('loading-state-stub').exists()).toBe(true);
  wrapper.get('button').element.click();
  expect(wrapper.emitted('close')).toHaveLength(1);
  wrapper.unmount();
});

it('warms only trusted registered readers and editors and deduplicates reusable modules', async () => {
  const read = vi.fn(async () => ({}));
  const edit = vi.fn(async () => ({}));
  const other = vi.fn(async () => ({}));
  const runtime = new FieldRegistry(
    { short_text: { handler: 'text', read: 'read', edit: 'edit' } },
    new Map([['text', new TextHandler()]]),
    new Map([
      ['read', {}],
      ['edit', {}],
    ]),
    new Map([
      ['read', read],
      ['edit', edit],
      ['unrelated', other],
    ]),
  );
  await runtime.preload([
    field('title'),
    field('notes'),
    field('computed', 'formula', {
      computed: true,
      resultType: 'short_text',
    }),
  ]);
  expect(read).toHaveBeenCalledOnce();
  expect(edit).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
});

it('removes old body action widgets from presentation without mutating published layouts', () => {
  const layout: LayoutDocument = {
    formatVersion: 4,
    entity: 'WorkItem',
    kind: 'detail',
    leftWidgets: [
      {
        id: 'actions-group',
        kind: 'group',
        x: 0,
        y: 0,
        width: 12,
        height: 1,
        children: [{ id: 'legacy-actions', kind: 'actions', x: 0, y: 0, width: 12, height: 1 }],
      },
    ],
    tabs: [
      {
        id: 'details',
        widgets: [
          { id: 'action', kind: 'actions', x: 0, y: 0, width: 12, height: 1 },
          { id: 'field', kind: 'field', field: 'name', x: 0, y: 1, width: 12, height: 1 },
        ],
      },
    ],
  };
  const presented = recordDetailPresentationLayout(layout);
  expect(presented.leftWidgets).toEqual([]);
  expect(presented.tabs?.[0]?.widgets.map((widget) => widget.id)).toEqual(['field']);
  expect(layout.leftWidgets?.[0]?.children?.[0]?.kind).toBe('actions');
  expect(layout.tabs?.[0]?.widgets).toHaveLength(2);
});
