// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { Controls } from '@vue-flow/controls';
import { VueFlow } from '@vue-flow/core';
import PipelineCanvas from '@platform/configuration/views/PipelineCanvas.vue';
import { newPipeline } from '@core/pipelines/pipeline-editing';

let view: VueWrapper | undefined;
let shell: HTMLElement | undefined;
afterEach(() => {
  view?.unmount();
  shell?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('fits the settings viewport below its toolbar and adapts to resize, scrolling and hidden panels', async () => {
  vi.stubGlobal('innerHeight', 1000);
  let top = 300;
  let hidden = false;
  let notify: (() => void) | undefined;
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        notify = () => callback([], this as unknown as ResizeObserver);
      }
      observe() {}
      disconnect() {
        disconnect();
      }
    },
  );
  shell = document.createElement('div');
  shell.className = 'app-content';
  const page = document.createElement('div');
  page.className = 'page';
  page.style.paddingBottom = '24px';
  shell.append(page);
  document.body.append(shell);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains('pipeline-canvas')
      ? new DOMRect(0, top - (shell?.scrollTop ?? 0), 800, 400)
      : new DOMRect(0, 40, 1000, window.innerHeight - 40);
  });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
    () => (hidden ? [] : [new DOMRect(0, top, 800, 400)]) as unknown as DOMRectList,
  );
  view = mount(PipelineCanvas, {
    attachTo: page,
    props: { pipeline: newPipeline(1) },
    global: {
      stubs: { VueFlow: true, Background: true, Controls: true, AppIcon: true },
    },
  });
  await flushPromises();
  const height = () => (view!.element as HTMLElement).style.height;
  expect(height()).toBe('676px');
  shell.scrollTop = 100;
  window.dispatchEvent(new Event('resize'));
  await flushPromises();
  expect(height()).toBe('676px');
  vi.stubGlobal('innerHeight', 1200);
  window.dispatchEvent(new Event('resize'));
  await flushPromises();
  expect(height()).toBe('876px');
  top = 400;
  notify?.();
  await flushPromises();
  expect(height()).toBe('776px');
  hidden = true;
  top = 500;
  notify?.();
  await flushPromises();
  expect(height()).toBe('776px');
  hidden = false;
  notify?.();
  await flushPromises();
  expect(height()).toBe('676px');
  view.unmount();
  view = undefined;
  expect(disconnect).toHaveBeenCalledOnce();
});

it('reuses VueFlow controls in the same graph with Tabler icons and keeps stage/transition mapping', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const pipeline = newPipeline(1);
  view = mount(PipelineCanvas, {
    props: { pipeline },
    global: {
      stubs: {
        VueFlow: { props: ['id', 'nodes', 'edges'], template: '<div><slot /></div>' },
        Background: true,
        AppIcon: { props: ['name'], template: '<span :data-icon="name" />' },
      },
    },
  });
  await flushPromises();
  expect(view.getComponent(Controls).props()).toMatchObject({
    position: 'top-left',
    showInteractive: false,
    fitViewParams: { padding: 0.25 },
  });
  expect(view.findAll('[data-icon]').map((item) => item.attributes('data-icon'))).toEqual([
    'zoom-in',
    'zoom-out',
    'arrows-maximize',
  ]);
  const flow = view.getComponent(VueFlow);
  expect(flow.props('nodes')?.map((node: { id: string }) => node.id)).toEqual(
    pipeline.stages.map((stage) => stage.id),
  );
  flow.vm.$emit('node-click', { node: { id: pipeline.stages[0]!.id } });
  flow.vm.$emit('edge-click', { edge: { id: pipeline.transitions[0]!.id } });
  expect(view.emitted('stage')).toEqual([[pipeline.stages[0]!.id]]);
  expect(view.emitted('transition')).toEqual([[pipeline.transitions[0]!.id]]);
  const start = pipeline.stages.find((stage) => stage.role === 'start')!;
  const success = pipeline.stages.find((stage) => stage.role === 'success')!;
  const work = pipeline.stages.find((stage) => stage.role === 'normal')!;
  flow.vm.$emit('connect', { source: success.id, target: start.id });
  expect(view.emitted('connect')).toBeUndefined();
  flow.vm.$emit('connect', { source: work.id, target: start.id });
  expect(view.emitted('connect')).toEqual([[work.id, start.id]]);
});
