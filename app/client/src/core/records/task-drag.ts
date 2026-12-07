import { shallowRef } from 'vue';
import type { RecordEnvelope } from './contracts';
import { createHierarchicalDrop } from '@core/ui/hierarchical-drop';
import { createDragPreview } from '@core/ui/drag-preview';
import { usePointerDrag, type DragGesture } from '@core/ui/use-pointer-drag';
import { AutoScroller } from '@dnd-kit/dom';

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
  const pointer = usePointerDrag(undefined, 'any', { plugins: [AutoScroller] });
  let owner: HTMLElement | undefined;

  function cancel(element: HTMLElement) {
    if (owner === element) pointer.cancel();
  }

  function startPointer(
    event: PointerEvent,
    element: HTMLElement,
    prepare: () => DragGesture | undefined,
  ) {
    let accepted = false;
    pointer.start(event, element, () => {
      const view = element.ownerDocument.defaultView;
      if (!view) return;
      const gesture = prepare();
      if (!gesture) return;
      accepted = true;
      owner = element;
      let moved = false;
      function suppressClick(click: MouseEvent) {
        click.preventDefault();
        click.stopPropagation();
      }
      return {
        ...gesture,
        move(move) {
          if (!moved) {
            moved = true;
            view.addEventListener('click', suppressClick, true);
          }
          gesture.move?.(move);
        },
        finish(release) {
          owner = undefined;
          if (moved)
            view.setTimeout(() => view.removeEventListener('click', suppressClick, true), 0);
          gesture.finish(release);
        },
      };
    });
    return accepted;
  }

  function start(event: PointerEvent, source: DraggedTask, allowed: () => boolean = () => true) {
    const row = event.currentTarget;
    if (!(row instanceof HTMLElement)) return false;
    return startPointer(event, row, () => {
      if (!allowed()) return;
      dropped.value = undefined;
      return prepareTask(event, row, source, allowed);
    });
  }

  function prepareTask(
    event: PointerEvent,
    row: HTMLElement,
    source: DraggedTask,
    allowed: () => boolean,
  ): DragGesture | undefined {
    const document = row.ownerDocument;
    if (!document.defaultView) return;
    const view: Window = document.defaultView;
    const { clientX, clientY } = event;
    const origin = row.getBoundingClientRect();
    let preview: HTMLElement | undefined;

    let hierarchy: ReturnType<typeof createHierarchicalDrop> | undefined;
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
      if (!preview) {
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
      }
      preview.style.transform = `translate3d(${event.clientX - clientX}px,${event.clientY - clientY}px,0)`;
      locate(event);
    }
    function finish(release?: PointerEvent) {
      if (release && preview) locate(release);
      const destination = release && preview && allowed() ? target.value : undefined;
      if (
        release &&
        preview?.animate &&
        !view.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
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
    function clean() {
      cancelRoot();
      hierarchy?.dispose();
      if (preview || dragging.value !== undefined)
        delete document.documentElement.dataset['dragCursor'];
      dragging.value = undefined;
      sourceTask.value = undefined;
      target.value = undefined;
      preview?.remove();
    }
    return { move, finish };
  }

  return { target, dragging, sourceTask, dropped, start, startPointer, cancel };
}
