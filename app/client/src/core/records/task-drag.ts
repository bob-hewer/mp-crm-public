import { onScopeDispose, shallowRef } from 'vue';
import type { RecordEnvelope } from './contracts';
import { createHierarchicalDrop } from '@core/ui/hierarchical-drop';
import { createDragPreview } from '@core/ui/drag-preview';

export interface DraggedTask {
  treeParent?: RecordEnvelope;
  record: RecordEnvelope;
  modelRevision: string;
  sourceListId?: string;
  sourceBoardOwnerId?: string;
}

export type TaskListDestination =
  { kind: 'list'; id: string } | { kind: 'crm'; id: string } | { kind: 'inbox'; id: 'inbox' };

export type TaskDropTarget =
  | TaskListDestination
  | { kind: 'board'; id: string; stageId?: string }
  | { kind: 'backlog'; id: string }
  | { kind: 'root'; id: string }
  | { kind: 'row'; id: string; placement: 'inside' | 'before' | 'after' };

export function taskDropTarget(
  hit: Element | null,
  source: DraggedTask,
  clientY = 0,
  deltaX = 0,
): TaskDropTarget | undefined {
  const element = hit?.closest<HTMLElement>('[data-task-drop]');
  const id = element?.dataset['taskDrop'];
  if (!element || !id) return;
  if (element.dataset['taskDropKind'] === 'root')
    return source.treeParent ? { kind: 'root', id } : undefined;
  if (element.dataset['taskDropKind'] === 'list')
    return id === source.sourceListId ? undefined : { kind: 'list', id };
  if (element.dataset['taskDropKind'] === 'crm') return { kind: 'crm', id };
  if (element.dataset['taskDropKind'] === 'inbox') return { kind: 'inbox', id: 'inbox' };
  if (
    element.dataset['taskDropKind'] === 'backlog' ||
    element.dataset['taskDropKind'] === 'board'
  ) {
    if ((source.sourceBoardOwnerId ?? source.sourceListId) !== element.dataset['taskList']) return;
    return element.dataset['taskDropKind'] === 'backlog'
      ? { kind: 'backlog', id }
      : { kind: 'board', id, stageId: element.dataset['taskStage'] };
  }
  if (id === source.record.id) return;
  const bounds = element.getBoundingClientRect();
  const fraction = (clientY - bounds.top) / bounds.height;
  const nest =
    element.dataset['taskParent'] === 'true' &&
    (element.dataset['taskRank'] !== 'true' ||
      (fraction >= 0.25 && fraction <= 0.75 && deltaX > 24));
  return {
    kind: 'row',
    id,
    placement: nest ? 'inside' : fraction < 0.5 ? 'before' : 'after',
  };
}

export function createTaskDragState() {
  const target = shallowRef<TaskDropTarget>();
  const dragging = shallowRef<string>();
  const sourceTask = shallowRef<DraggedTask>();
  const dropped = shallowRef<{ source: DraggedTask; target: TaskDropTarget }>();
  let active: { id: string; cancel: () => void } | undefined;

  function cancel(id?: string) {
    if (!id || active?.id === id) active?.cancel();
  }

  function start(event: PointerEvent, source: DraggedTask) {
    if (!(event.currentTarget instanceof HTMLElement) || !event.isPrimary || event.button !== 0)
      return;
    const row: HTMLElement = event.currentTarget;
    cancel();
    dropped.value = undefined;
    const document = row.ownerDocument;
    if (!document.defaultView) return;
    const view: Window = document.defaultView;
    const { pointerId, clientX, clientY } = event;
    const origin = row.getBoundingClientRect();
    let preview: HTMLElement | undefined;

    let hierarchy: ReturnType<typeof createHierarchicalDrop> | undefined;
    let lastX: number | undefined;
    let lastY: number | undefined;
    let rootTimer: number | undefined;
    let rootAnchor: HTMLElement | undefined;
    function cancelRoot() {
      view.clearTimeout(rootTimer);
      rootTimer = undefined;
      rootAnchor = undefined;
    }

    function subtree(element: HTMLElement) {
      const next = element.nextElementSibling;
      return next instanceof HTMLElement &&
        next.dataset['hierarchyChildren'] === element.dataset['taskDrop'] &&
        next.hasAttribute('data-hierarchy-children')
        ? next
        : undefined;
    }
    function indicate(destination?: TaskDropTarget) {
      target.value = destination;
      document.documentElement.dataset['dragCursor'] = destination ? 'grabbing' : 'not-allowed';
    }
    function locate(event: PointerEvent) {
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      const candidate = hit?.closest<HTMLElement>('[data-task-drop]');
      if (candidate !== rootAnchor) cancelRoot();
      if (candidate?.dataset['crmTree'] && candidate.dataset['taskDropKind'] === 'root') {
        if (candidate !== rootAnchor) {
          hierarchy?.leave();
          indicate();
          rootAnchor = candidate;
          rootTimer = view.setTimeout(() => indicate(taskDropTarget(candidate, source)), 500);
        }
        return;
      }
      if (hierarchy && hit && hierarchy.slot.contains(hit)) return hierarchy.hoverSlot();
      // Grid gaps hit the list itself. Keep the insertion slot where it is
      // while crossing a gap, so the next row is measured in its shifted position.
      if (hierarchy && hit?.matches('[data-task-tree-rows]')) return hierarchy.hoverSlot();
      const anchor = hit?.closest<HTMLElement>('[data-task-drop]');
      const id = anchor?.dataset['taskDrop'];
      if (anchor && id && id !== source.record.id && anchor.dataset['taskDropKind'] === 'row') {
        const crm = !!anchor.dataset['crmTree'];
        const sameParent = anchor.dataset['taskTreeParent'] === source.treeParent?.id;
        const rank =
          anchor.dataset['taskRank'] === 'true' &&
          anchor.dataset['taskList'] === source.sourceListId &&
          (!crm || sameParent);
        const bounds = anchor.getBoundingClientRect();
        const fraction = (event.clientY - bounds.top) / bounds.height;
        const nest =
          source.record.values.isCrmRoot !== true &&
          anchor.dataset['taskParent'] === 'true' &&
          (!crm || !rank || (fraction >= 0.2 && fraction <= 0.8));
        hierarchy?.hover(anchor, event.clientY, rank && !(crm && nest), nest, subtree(anchor), crm);
      } else {
        hierarchy?.leave();
        indicate(
          anchor?.dataset['taskDropKind'] === 'row' ? undefined : taskDropTarget(hit, source),
        );
      }
    }
    function move(event: PointerEvent) {
      if (event.pointerId !== pointerId) return;
      if (!preview) {
        if (Math.hypot(event.clientX - clientX, event.clientY - clientY) < 5) return;
        preview = createDragPreview(row, origin, 'data-task-drop');
        hierarchy = createHierarchicalDrop(
          row,
          origin.height,
          (anchor, placement) => {
            const id = anchor.dataset['taskDrop'];
            indicate(id && placement ? { kind: 'row', id, placement } : undefined);
          },
          subtree(row),
        );
        dragging.value = source.record.id;
        sourceTask.value = source;
        view.addEventListener('click', suppressClick, true);
      }
      event.preventDefault();
      preview.style.transform = `translate3d(${event.clientX - clientX}px,${event.clientY - clientY}px,0)`;
      locate(event);
      lastX = event.clientX;
      lastY = event.clientY;
    }
    function end(event: PointerEvent) {
      if (event.pointerId !== pointerId) return;
      if (preview && (lastX !== event.clientX || lastY !== event.clientY)) locate(event);
      const destination = target.value;
      if (preview?.animate && !view.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const ghost = preview;
        preview = undefined;
        const animation = ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 140,
          easing: 'ease-out',
          fill: 'forwards',
        });
        const remove = () => ghost.remove();
        void animation.finished.then(remove, remove);
      }
      clean();
      if (destination) dropped.value = { source, target: destination };
    }
    function suppressClick(event: MouseEvent) {
      event.preventDefault();
      event.stopPropagation();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') clean();
    }
    function clean() {
      cancelRoot();
      hierarchy?.dispose();
      active = undefined;
      const moved = dragging.value !== undefined;
      dragging.value = undefined;
      sourceTask.value = undefined;
      target.value = undefined;
      preview?.remove();
      view.removeEventListener('pointermove', move);
      view.removeEventListener('pointerup', end);
      view.removeEventListener('pointercancel', clean);
      view.removeEventListener('blur', clean);
      view.removeEventListener('keydown', escape);
      if (moved) {
        delete document.documentElement.dataset['dragCursor'];
        view.setTimeout(() => view.removeEventListener('click', suppressClick, true), 0);
      }
    }
    active = { id: source.record.id, cancel: clean };
    view.addEventListener('pointermove', move, { passive: false });
    view.addEventListener('pointerup', end);
    view.addEventListener('pointercancel', clean);
    view.addEventListener('blur', clean);
    view.addEventListener('keydown', escape);
  }

  onScopeDispose(() => cancel());
  return { target, dragging, sourceTask, dropped, start, cancel };
}
