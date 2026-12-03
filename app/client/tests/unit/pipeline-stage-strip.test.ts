// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import PipelineStageStrip from '@core/pipelines/PipelineStageStrip.vue';
import { newPipeline } from '@core/pipelines/pipeline-editing';

vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: { props: ['items'], template: '<div><slot /></div>' },
}));
afterEach(() => vi.unstubAllGlobals());

it.each(['success', 'failure'] as const)('shows a single colored tile for %s', (role) => {
  const pipeline = newPipeline(1);
  const current = pipeline.stages.find((stage) => stage.role === role)!;
  const view = mount(PipelineStageStrip, {
    props: { pipeline, currentStageId: current.id, selectableStageIds: [] },
    slots: { leading: 'История', actions: 'Переоткрыть' },
  });
  expect(view.get('[role="status"]').text()).toBe(current.label);
  expect(view.get('[role="status"]').attributes('style')).toContain('background-color:');
  expect(view.find('.pipeline-bar__segments').exists()).toBe(false);
  expect(view.text()).toContain('История');
  expect(view.text()).toContain('Переоткрыть');
  view.unmount();
});

it('excludes both final roles from regular segments and the narrow overflow menu', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: (entries: { contentRect: { width: number } }[]) => void) {}
      observe() {
        this.callback([{ contentRect: { width: 150 } }]);
      }
      disconnect() {}
    },
  );
  const pipeline = newPipeline(1);
  const current = pipeline.stages.find((stage) => stage.role === 'normal')!;
  const view = mount(PipelineStageStrip, {
    props: {
      pipeline,
      currentStageId: current.id,
      selectableStageIds: pipeline.stages.map((stage) => stage.id),
    },
  });
  await nextTick();
  expect(view.get('.pipeline-stage--current').text()).toBe(current.label);
  expect(view.findAll('.pipeline-stage:not(.pipeline-stage--menu)')).toHaveLength(1);
  expect((view.getComponent(UDropdownMenu).props() as { items: unknown }).items).toEqual([
    { label: pipeline.stages[0]!.label, onSelect: expect.any(Function) },
  ]);
  expect(view.find('[role="status"]').exists()).toBe(false);
  view.unmount();
});
