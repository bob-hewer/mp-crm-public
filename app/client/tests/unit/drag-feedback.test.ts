// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { installDragFeedback } from '@core/ui/drag-feedback';

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
});

function start(source: HTMLElement) {
  const setDragImage = vi.fn();
  const event = new Event('dragstart', { bubbles: true });
  Object.defineProperty(event, 'dataTransfer', { value: { setDragImage } });
  source.dispatchEvent(event);
  return setDragImage;
}

it('leaves a native editor drag image and source visibility under the editor owner', () => {
  dispose = installDragFeedback();
  const editor = document.createElement('div');
  editor.dataset['dragFeedback'] = 'native';
  const handle = document.createElement('div');
  handle.setAttribute('draggable', 'true');
  editor.append(handle);
  document.body.append(editor);
  const setDragImage = start(handle);
  expect(setDragImage).not.toHaveBeenCalled();
  expect(document.querySelector('.drag-ghost')).toBeNull();
  expect(handle.classList.contains('drag-source')).toBe(false);
});

it('preserves custom feedback for existing configuration drag sources', () => {
  dispose = installDragFeedback();
  const source = document.createElement('div');
  source.className = 'layout-field';
  source.setAttribute('draggable', 'true');
  document.body.append(source);
  const setDragImage = start(source);
  expect(setDragImage).toHaveBeenCalledOnce();
  expect(document.querySelector('.drag-ghost')).not.toBeNull();
  document.dispatchEvent(new Event('dragend', { bubbles: true }));
  expect(document.querySelector('.drag-ghost')).toBeNull();
});
