import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { tv } from '@nuxt/ui/utils/tv';
import textareaTheme from '#build/ui/textarea';
import { fieldFocusClasses } from '../field-theme';
import type { ControlProps } from './control-props';

const theme = tv(textareaTheme);

// TaskItem reverts attempted read-only changes but still renders a focusable checkbox.
export const documentTaskCheckboxes = Extension.create({
  name: 'documentTaskCheckboxes',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        view(view) {
          const reflectEditable = () => {
            const disabled = !view.editable;
            for (const checkbox of view.dom.querySelectorAll<HTMLInputElement>(
              'ul[data-type="taskList"] input[type="checkbox"]',
            )) {
              if (checkbox.disabled !== disabled) checkbox.disabled = disabled;
            }
          };
          reflectEditable();
          return { update: reflectEditable };
        },
      }),
    ];
  },
});

// UEditor supplies one surface for the document and its toolbar. Apply the textarea
// theme to that surface instead of asking the editable text node to draw a second ring.
export function documentFieldSurface(props: ControlProps, focused: boolean, layout: string) {
  const editable = !props.disabled && !props.readOnly;
  const variant = !editable
    ? 'none'
    : focused || props.invalid
      ? 'outline'
      : (props.variant ?? (props.quiet ? 'ghost' : 'outline'));
  return theme({
    size: props.size ?? 'sm',
    variant,
    color: props.invalid ? 'error' : 'primary',
    highlight: editable && Boolean(props.invalid),
  }).base({
    class: [
      layout,
      fieldFocusClasses.composite,
      editable && !props.invalid && 'has-focus-visible:ring-primary',
    ],
  });
}
