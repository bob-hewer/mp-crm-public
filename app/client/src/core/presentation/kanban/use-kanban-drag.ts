import { nextTick, onBeforeUnmount, ref, shallowRef } from 'vue';
import type { RecordEnvelope } from '@core/records/contracts';
import type { Placement } from '../contracts';
import { createDragPreview } from '@core/ui/drag-preview';

export interface KanbanSlot {
  option: string | null;
  before?: string;
  height: number;
}

/** The board owns one drag and one insertion slot, independently of native HTML drag. */
export function useKanbanDrag<T extends { id: string } = RecordEnvelope>(
  commit: (option: string, placement: Placement, record: T) => void,
  canDrop: (option: string, record: T) => boolean = () => true,
  external?: {
    start?(record: T): void;
    end?(): void;
    canDrop?(element: Element, record: T, clientY: number, deltaX: number): boolean;
    drop?(element: Element, record: T, clientY: number, deltaX: number): void;
  },
) {
  const dragging = shallowRef<{ record: T; option: string | null }>();
  const slot = ref<KanbanSlot>();
  const armed = ref(false);
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let lastEdgeFlip = 0;
  const landing = new Set<HTMLElement>();
  let lastPointer: PointerEvent | undefined;
  let session:
    | {
        source: HTMLElement;
        board: HTMLElement;
        record: T;
        option: string | null;
        origin: DOMRect;
        original: KanbanSlot;
        x: number;
        y: number;
        pointer: number;
        ghost?: HTMLElement;
        finishing?: boolean;
        armed: boolean;
      }
    | undefined;
  const suppressClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  function clean() {
    clearTimeout(holdTimer);
    holdTimer = undefined;
    armed.value = false;
    lastEdgeFlip = 0;
    if (dragging.value) external?.end?.();
    session?.ghost?.remove();
    session = undefined;
    lastPointer = undefined;
    dragging.value = undefined;
    slot.value = undefined;
    delete document.documentElement.dataset['dragCursor'];
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancel);
    window.removeEventListener('keydown', key);
    window.removeEventListener('blur', cancel);
    setTimeout(() => window.removeEventListener('click', suppressClick, true), 0);
  }
  function start(event: PointerEvent, record: T, option: string | null, holdDelayMs = 0) {
    if (event.button !== 0 || session || !(event.currentTarget instanceof HTMLElement)) return;
    const source = event.currentTarget;
    const board = source.closest<HTMLElement>('.kanban-board');
    if (!board) return;
    const origin = source.getBoundingClientRect();
    session = {
      source,
      board,
      record,
      option,
      origin,
      x: event.clientX,
      y: event.clientY,
      pointer: event.pointerId,
      armed: holdDelayMs <= 0,
      original: {
        option,
        before:
          source.nextElementSibling instanceof HTMLElement
            ? source.nextElementSibling.dataset['kanbanRecord']
            : undefined,
        height: origin.height,
      },
    };
    armed.value = holdDelayMs <= 0;
    if (holdDelayMs > 0) {
      const current = session;
      holdTimer = setTimeout(() => {
        if (session !== current) return;
        current.armed = true;
        armed.value = true;
      }, holdDelayMs);
    }
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key);
    window.addEventListener('blur', cancel);
  }
  function move(event: PointerEvent) {
    const current = session;
    if (!current || current.finishing || current.pointer !== event.pointerId) return;
    lastPointer = event;
    if (!current.armed) {
      // A regular touch swipe wins over card dragging. Only a stationary hold arms drag.
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) > 8) clean();
      return;
    }
    if (!current.ghost) {
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < 5) return;
      current.ghost = createDragPreview(current.source, current.origin, 'data-kanban-record');
      dragging.value = { record: current.record, option: current.option };
      external?.start?.(current.record);
      slot.value = current.original;
      window.addEventListener('click', suppressClick, true);
    }
    event.preventDefault();
    // An armed drag at the screen edge flips one mobile column at a time.
    if (current.board.dataset['mobileKanban'] === 'true') {
      const strip = current.board.querySelector<HTMLElement>('.kanban-scroll');
      const first = strip?.querySelector<HTMLElement>('.kanban-column');
      if (strip && first) {
        const bounds = strip.getBoundingClientRect();
        const edge =
          event.clientX < bounds.left + 32 ? -1 : event.clientX > bounds.right - 32 ? 1 : 0;
        const now = performance.now();
        if (edge && now - lastEdgeFlip > 520) {
          const step =
            first.getBoundingClientRect().width +
            (parseFloat(getComputedStyle(strip).columnGap) || 8);
          const columns = strip.querySelectorAll('.kanban-column').length;
          const currentIndex = Math.round(strip.scrollLeft / step);
          const targetIndex = Math.max(0, Math.min(columns - 1, currentIndex + edge));
          if (currentIndex !== targetIndex) {
            lastEdgeFlip = now;
            strip.scrollTo({ left: targetIndex * step, behavior: 'smooth' });
          }
        }
      }
    }
    current.ghost.style.transform = `translate3d(${event.clientX - current.x}px, ${event.clientY - current.y}px, 0)`;
    const element = document.elementFromPoint(event.clientX, event.clientY);
    const column = element?.closest<HTMLElement>('[data-kanban-option]');
    if (
      !column ||
      !current.board.contains(column) ||
      column.dataset['kanbanCanDrop'] !== 'true' ||
      !canDrop(column.dataset['kanbanOption']!, current.record)
    ) {
      slot.value = undefined;
      document.documentElement.dataset['dragCursor'] =
        element &&
        external?.canDrop?.(element, current.record, event.clientY, event.clientX - current.x)
          ? 'grabbing'
          : 'not-allowed';
      return;
    }
    document.documentElement.dataset['dragCursor'] = 'grabbing';
    const option = column.dataset['kanbanOption']!;
    const container = column.querySelector<HTMLElement>('.kanban-cards')!;
    const bounds = container.getBoundingClientRect();
    const nodes = Array.from(
      container.querySelectorAll<HTMLElement>('[data-kanban-record]'),
    ).filter((node) => node.dataset['kanbanRecord'] !== current.record.id);
    const middle = (index: number) =>
      bounds.top + nodes[index]!.offsetTop - container.scrollTop + nodes[index]!.offsetHeight / 2;
    let index =
      slot.value?.option === option
        ? slot.value.before
          ? nodes.findIndex((node) => node.dataset['kanbanRecord'] === slot.value?.before)
          : nodes.length
        : -1;
    if (index < 0) {
      index = nodes.findIndex((_, i) => event.clientY < middle(i));
      if (index < 0) index = nodes.length;
    } else {
      while (index > 0 && event.clientY < middle(index - 1)) index--;
      while (index < nodes.length && event.clientY > middle(index)) index++;
    }
    const before = nodes[index]?.dataset['kanbanRecord'];
    // Pointer movement within one insertion slot only moves the ghost. Do not
    // invalidate the board and every column on every pointer event.
    if (slot.value?.option !== option || slot.value.before !== before) {
      slot.value = { option, before, height: current.origin.height };
    }
    if (event.clientY < bounds.top + 24) container.scrollTop -= 12;
    else if (event.clientY > bounds.bottom - 24) container.scrollTop += 12;
  }
  async function finish(accepted: boolean) {
    const current = session;
    if (!current || current.finishing) return;
    if (!current.ghost) {
      clean();
      return;
    }
    current.finishing = true;
    const target =
      accepted && slot.value?.option != null && canDrop(slot.value.option, current.record)
        ? slot.value
        : undefined;
    slot.value = target ?? current.original;
    delete document.documentElement.dataset['dragCursor'];
    await nextTick();
    if (session !== current) return;
    const destination =
      current.board.querySelector<HTMLElement>('.kanban-drop-space')?.getBoundingClientRect() ??
      current.origin;
    const ghost = current.ghost;
    const animation =
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches && ghost.animate
        ? ghost
            .animate(
              [
                { transform: ghost.style.transform },
                {
                  transform: `translate3d(${destination.left - current.origin.left}px, ${destination.top - current.origin.top}px, 0)`,
                },
              ],
              { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' },
            )
            .finished.catch(() => undefined)
        : Promise.resolve();
    if (target?.option != null) {
      if (target.option !== current.original.option || target.before !== current.original.before)
        commit(
          target.option,
          target.before ? { kind: 'before', recordId: target.before } : { kind: 'end' },
          current.record,
        );
      // The landing animation is decoration, not ownership of the next gesture.
      current.ghost = undefined;
      landing.add(ghost);
      clean();
      await animation;
      ghost.remove();
      landing.delete(ghost);
      return;
    }
    await animation;
    if (session !== current) return;
    clean();
  }
  const up = (event: PointerEvent) => {
    if (event.pointerId !== session?.pointer || !session) return;
    if (session.ghost) {
      move(event);
      const element = document.elementFromPoint(event.clientX, event.clientY);
      if (
        !slot.value &&
        element &&
        external?.canDrop?.(element, session.record, event.clientY, event.clientX - session.x)
      ) {
        try {
          external.drop?.(element, session.record, event.clientY, event.clientX - session.x);
        } finally {
          clean();
        }
        return;
      }
    }
    void finish(true);
  };
  const cancel = () => {
    void finish(false);
  };
  const key = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  };
  onBeforeUnmount(() => {
    clean();
    for (const ghost of landing) ghost.remove();
    landing.clear();
  });
  return {
    dragging,
    slot,
    armed,
    start,
    cancel,
    refresh: () => {
      if (lastPointer) move(lastPointer);
    },
  };
}
