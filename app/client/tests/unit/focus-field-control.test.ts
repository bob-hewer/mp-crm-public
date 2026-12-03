// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { focusFieldControl } from '@core/ui/focus-field-control';

it.each(['enum', 'multi_enum'])('limits only single enum activation to its pill (%s)', (type) => {
  const root = document.createElement('div');
  root.dataset['fieldType'] = type;
  root.innerHTML =
    '<button class="pill-menu-trigger" aria-haspopup="menu"><span>Selected</span></button>';
  const button = root.querySelector('button')!;
  const opened = vi.fn();
  button.addEventListener('click', opened);
  root.addEventListener('click', focusFieldControl);
  root.click();
  expect(opened).toHaveBeenCalledTimes(type === 'enum' ? 0 : 1);
  opened.mockClear();
  button.querySelector('span')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  expect(opened).toHaveBeenCalledOnce();
});

it('still focuses a text control from its empty field area', () => {
  const root = document.createElement('div');
  root.innerHTML = '<input>';
  document.body.append(root);
  root.addEventListener('click', focusFieldControl);
  root.click();
  expect(document.activeElement).toBe(root.querySelector('input'));
  root.remove();
});
