// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { widgetLabelWidthBounds } from '@core/layouts/widget-label-width';

afterEach(() => document.body.replaceChildren());

function field(control: string, width = 444) {
  const container = document.createElement('section');
  container.innerHTML = `<div class="record-field-shell" style="column-gap: 4px; --field-default-width: 200px">
    <div class="record-field-heading"><label>Label</label></div>${control}</div>`;
  document.body.append(container);
  const shell = container.querySelector<HTMLElement>('.record-field-shell')!;
  Object.defineProperties(shell, {
    offsetWidth: { value: width },
    clientWidth: { value: width },
  });
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 35, 20));
  for (const item of container.querySelectorAll<HTMLElement>('[data-test-width]'))
    vi.spyOn(item, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, Number(item.dataset.testWidth), 28),
    );
  return container;
}

it('counts the width reserved by native trailing actions once', () => {
  const container = field(`<div class="field-input-control">
    <input style="padding: 0 63px 0 5px; min-width: 170px" />
    <span data-slot="trailing" style="position: absolute" data-test-width="58"></span>
  </div>`);
  expect(widgetLabelWidthBounds(container)).toEqual({ minimum: 35, maximum: 212 });
});

it.each([
  '<div class="field-temporal-control" style="min-width: 200px"></div>',
  '<button role="combobox" style="min-width: 200px"></button>',
  // happy-dom does not inherit an unreferenced custom property into computed style.
  '<div class="field-temporal-control" style="min-width: min(200px, 100%); --field-default-width: 200px"></div>',
])('respects the native control minimum for %s', (control) => {
  expect(widgetLabelWidthBounds(field(control, 400))).toEqual({ minimum: 35, maximum: 196 });
});
