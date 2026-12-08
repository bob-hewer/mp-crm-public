import { onScopeDispose, ref } from 'vue';
import type { createTaskDragState } from '@core/records/task-drag';
import { createDragPreview } from '@core/ui/drag-preview';

interface SidebarRowRules<Row> {
  writable: (row: Row) => boolean;
  isGroup: (row: Row) => boolean;
  parent: (row: Row) => string;
}

export function sidebarRowDrop<Row extends { id: string }>(
  rules: SidebarRowRules<Row>,
  source: Row,
  over?: Row,
) {
  if (!rules.writable(source) || source.id === over?.id) return;
  if (rules.isGroup(source) && over && rules.parent(over)) return;
  if (!rules.isGroup(source) && over && rules.isGroup(over))
    return { parentId: over.id, before: undefined };
  return { parentId: over ? rules.parent(over) : '', before: over?.id };
}

type TaskPointer = Pick<ReturnType<typeof createTaskDragState>, 'startPointer' | 'cancel'>;

export function useSidebarRowDrag<Row extends { id: string }>(
  pointer: TaskPointer,
  options: SidebarRowRules<Row> & {
    rows: () => readonly Row[];
    commit: (source: Row, target: NonNullable<ReturnType<typeof sidebarRowDrop<Row>>>) => void;
  },
) {
  const targetId = ref<string>();
  let owner: HTMLElement | undefined;
  onScopeDispose(() => {
    if (owner) pointer.cancel(owner);
  });

  function startDrag(event: PointerEvent, row: Row) {
    const source = event.currentTarget;
    if (
      !(source instanceof HTMLElement) ||
      !options.writable(row) ||
      (event.target instanceof Element && event.target.closest('[aria-haspopup]'))
    )
      return;
    const nav = source.closest<HTMLElement>('[data-task-list-nav]');
    if (!nav) return;
    const document = source.ownerDocument;
    const { clientX, clientY } = event;
    pointer.startPointer(event, source, () => {
      owner = source;
      const bounds = source.getBoundingClientRect();
      let preview: HTMLElement | undefined;
      const destination = (move: PointerEvent) => {
        const hit = document.elementFromPoint(move.clientX, move.clientY);
        if (!hit || !nav.contains(hit)) return;
        const root = hit.closest('[data-task-list-root-drop]');
        const over = hit.closest<HTMLElement>('[data-task-list-row]')?.dataset.taskListRow;
        const current = options.rows().find((item) => item.id === row.id);
        const target = options.rows().find((item) => item.id === over);
        if (!current || (!root && !target)) return;
        const placement = sidebarRowDrop(options, current, target);
        return placement && { source: current, placement, id: target?.id ?? 'root' };
      };
      return {
        move(move: PointerEvent) {
          preview ??= createDragPreview(source, bounds, 'data-task-list-row');
          preview.style.transform = `translate3d(${move.clientX - clientX}px,${move.clientY - clientY}px,0)`;
          targetId.value = destination(move)?.id;
          document.documentElement.dataset.dragCursor = targetId.value ? 'grabbing' : 'not-allowed';
        },
        finish(release?: PointerEvent) {
          const drop = release && preview ? destination(release) : undefined;
          owner = undefined;
          if (preview) delete document.documentElement.dataset.dragCursor;
          preview?.remove();
          targetId.value = undefined;
          if (drop) options.commit(drop.source, drop.placement);
        },
      };
    });
  }
  return { targetId, startDrag };
}
