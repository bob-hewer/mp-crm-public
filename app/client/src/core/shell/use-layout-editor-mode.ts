import { toRef } from 'vue';
import { useShellUi } from './ui-state';

export function useLayoutEditorMode() {
  return toRef(useShellUi(), 'layoutEditorMode');
}
