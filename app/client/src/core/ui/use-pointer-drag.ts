import { ActivationConstraint } from '@dnd-kit/abstract';
import { DragDropManager, Draggable, PointerSensor } from '@dnd-kit/dom';
import { onScopeDispose, type ComponentPublicInstance } from 'vue';

class DragDistance extends ActivationConstraint<PointerEvent, { horizontal: boolean }> {
  private origin?: PointerEvent;

  onEvent(event: PointerEvent) {
    if (event.type === 'pointerdown') this.origin = event;
    if (event.type !== 'pointermove' || !this.origin) return;
    const dx = event.clientX - this.origin.clientX;
    const dy = event.clientY - this.origin.clientY;
    if ((this.options.horizontal ? Math.abs(dx) : Math.hypot(dx, dy)) >= 5) {
      this.activate(event);
    }
  }

  abort() {
    this.origin = undefined;
  }
}

class DragPointerSensor extends PointerSensor {
  onMove?: (event: PointerEvent) => void;
  onCleanup?: () => void;

  cancel() {
    this.manager.actions.stop({ canceled: true });
    this.cleanup();
  }

  protected override handlePointerMove(event: PointerEvent, source: Draggable) {
    super.handlePointerMove(event, source);
    // The manager batches dragmove notifications. Deliver the owned move before
    // pointerup so the consumer can resolve the last placement on a quick release.
    if (this.controller?.activated && this.manager.dragOperation.status.initialized) {
      this.onMove?.(event);
    }
  }

  protected override cleanup() {
    super.cleanup();
    // The manager emits no dragend when the pointer is released before activation.
    this.onCleanup?.();
  }
}

interface DragGesture {
  move(event: PointerEvent): void;
  finish(release?: PointerEvent): void;
}

interface DragSession {
  source: HTMLElement;
  pointerId: number;
  gesture: DragGesture;
  listeners: AbortController;
}

const occupiedDocuments = new WeakSet<Document>();

/** Owns pointer activation and cancellation. The surface owns placement and commit. */
export function usePointerDrag(
  prepare: (event: PointerEvent, id: string, element: HTMLElement) => DragGesture | undefined,
  axis: 'horizontal' | 'any' = 'any',
) {
  let session: DragSession | undefined;
  const sources = new Map<string, Draggable>();
  const manager = new DragDropManager({ modifiers: [], plugins: [], sensors: [] });
  const sensor = manager.registry.sensors.register(DragPointerSensor, {
    activationConstraints: () => [new DragDistance({ horizontal: axis === 'horizontal' })],
    preventActivation(event, source) {
      const { id, element } = source;
      if (
        typeof id !== 'string' ||
        !(element instanceof HTMLElement) ||
        occupiedDocuments.has(element.ownerDocument) ||
        event.defaultPrevented
      )
        return true;
      const gesture = prepare(event, id, element);
      if (!gesture) return true;
      arm(event.pointerId, element, gesture);
      return false;
    },
  });
  sensor.onMove = (event) => {
    if (session?.source.isConnected) session.gesture.move(event);
    else sensor.cancel();
  };
  sensor.onCleanup = () => finish();
  manager.monitor.addEventListener('dragend', ({ nativeEvent, canceled }) => {
    const release = nativeEvent instanceof PointerEvent ? nativeEvent : undefined;
    finish(!canceled && release?.pointerId === session?.pointerId ? release : undefined);
  });

  function finish(release?: PointerEvent) {
    const current = session;
    if (!current) return;
    session = undefined;
    const { ownerDocument } = current.source;
    occupiedDocuments.delete(ownerDocument);
    current.listeners.abort();
    const { pointerId } = current;
    if (ownerDocument.body.hasPointerCapture(pointerId)) {
      ownerDocument.body.releasePointerCapture(pointerId);
    }
    current.gesture.finish(current.source.isConnected ? release : undefined);
  }

  function bind(id: string, value: Element | ComponentPublicInstance | null) {
    const element = value instanceof HTMLElement ? value : undefined;
    const previous = sources.get(id);
    if (previous?.element === element) return;
    if (session && session.source === previous?.element) sensor.cancel();
    previous?.destroy();
    if (element) sources.set(id, new Draggable({ id, element }, manager));
    else sources.delete(id);
  }

  function arm(pointerId: number, source: HTMLElement, gesture: DragGesture) {
    const doc = source.ownerDocument;
    const listeners = new AbortController();
    const { signal } = listeners;
    session = { pointerId, source, gesture, listeners };
    occupiedDocuments.add(doc);
    const cancel = () => sensor.cancel();
    doc.defaultView?.addEventListener('blur', cancel, { signal });
    doc.defaultView?.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape') cancel();
      },
      { signal },
    );
    doc.addEventListener(
      'lostpointercapture',
      (event) => {
        if (event.pointerId !== pointerId) return;
        // Touch may capture on a descendant before activation. Its loss is
        // expected only when the sensor has already transferred capture to body.
        if (event.target === doc.body || !doc.body.hasPointerCapture(pointerId)) cancel();
      },
      { capture: true, signal },
    );
  }

  const cancel = () => sensor.cancel();
  onScopeDispose(() => {
    cancel();
    manager.destroy();
    sources.clear();
  });
  return { bind, cancel };
}
