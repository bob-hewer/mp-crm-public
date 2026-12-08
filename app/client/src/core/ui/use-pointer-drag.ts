import { ActivationConstraint } from '@dnd-kit/abstract';
import {
  DragDropManager,
  Draggable,
  PointerSensor,
  type DragDropManagerInput,
  type PointerSensorOptions,
} from '@dnd-kit/dom';
import { onScopeDispose, type ComponentPublicInstance } from 'vue';

type DragAxis = 'horizontal' | 'vertical' | 'any';

interface DragHold {
  delay: number;
  tolerance: number;
  ready: () => void;
}

class DragDistance extends ActivationConstraint<
  PointerEvent,
  { axis: DragAxis; threshold: number; hold?: DragHold; reject: () => void }
> {
  private origin?: PointerEvent;
  private holdTimer?: ReturnType<typeof setTimeout>;

  onEvent(event: PointerEvent) {
    if (event.type === 'pointerdown') {
      this.origin = event;
      const hold = this.options.hold;
      if (hold) {
        this.holdTimer = setTimeout(() => {
          this.holdTimer = undefined;
          hold.ready();
        }, hold.delay);
      }
    }
    if (event.type !== 'pointermove' || !this.origin) return;
    const dx = event.clientX - this.origin.clientX;
    const dy = event.clientY - this.origin.clientY;
    if (this.holdTimer !== undefined) {
      if (this.options.hold && Math.hypot(dx, dy) > this.options.hold.tolerance)
        this.options.reject();
      return;
    }
    const { axis, threshold } = this.options;
    const distance =
      axis === 'horizontal'
        ? Math.abs(dx)
        : axis === 'vertical'
          ? Math.abs(dy)
          : Math.hypot(dx, dy);
    if (distance >= threshold) this.activate(event);
  }

  abort() {
    clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
    this.origin = undefined;
  }
}

class DragPointerSensor extends PointerSensor {
  onMove?: (event: PointerEvent) => void;
  onCleanup?: () => void;

  start(event: PointerEvent, source: Draggable, options: PointerSensorOptions) {
    this.handlePointerDown(event, source, options);
  }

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

export interface DragGesture {
  hold?: DragHold;
  stopEscapePropagation?: boolean;
  move?(event: PointerEvent): void;
  accepts?(event: PointerEvent): boolean;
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
  prepare?: (event: PointerEvent, id: string, element: HTMLElement) => DragGesture | undefined,
  axis: DragAxis = 'any',
  options: { threshold?: number; plugins?: DragDropManagerInput['plugins'] } = {},
) {
  let session: DragSession | undefined;
  const sources = new Map<string, Draggable>();
  const manager = new DragDropManager({
    modifiers: [],
    plugins: options.plugins ?? [],
    sensors: [],
  });
  let owner: Draggable | undefined;
  function canPrepare(event: PointerEvent, element: HTMLElement) {
    return (
      element.isConnected &&
      !event.defaultPrevented &&
      !occupiedDocuments.has(element.ownerDocument)
    );
  }
  const sensorOptions: PointerSensorOptions = {
    activationConstraints: () => [
      new DragDistance({
        axis,
        threshold: options.threshold ?? 5,
        hold: session?.gesture.hold,
        reject: () => sensor.cancel(),
      }),
    ],
    preventActivation(event, source) {
      const { id, element } = source;
      if (
        typeof id !== 'string' ||
        !(element instanceof HTMLElement) ||
        !canPrepare(event, element)
      )
        return true;
      const gesture = prepare?.(event, id, element);
      if (!gesture) return true;
      arm(event.pointerId, element, gesture);
      return false;
    },
  };
  const sensor = manager.registry.sensors.register(DragPointerSensor, sensorOptions);
  sensor.onMove = (event) => {
    if (session?.source.isConnected) session.gesture.move?.(event);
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

  // Delegated surfaces already resolve the dragged item from pointerdown.
  // Keep the sensor attached to their stable root while Vue redraws the item.
  function start(
    event: PointerEvent,
    root: HTMLElement,
    prepareGesture: () => DragGesture | undefined,
  ) {
    if (!canPrepare(event, root)) return;
    if (owner?.element !== root) {
      owner?.destroy();
      owner = new Draggable({ id: 0, element: root, register: false }, manager);
      owner.register();
    }
    sensor.start(event, owner, {
      ...sensorOptions,
      preventActivation() {
        const gesture = prepareGesture();
        if (!gesture) return true;
        arm(event.pointerId, root, gesture);
        return false;
      },
    });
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
        if (event.key === 'Escape') {
          event.preventDefault();
          if (gesture.stopEscapePropagation) event.stopPropagation();
          cancel();
        }
      },
      { capture: true, signal },
    );
    const accepts = gesture.accepts;
    if (accepts) {
      // Cancel before the sensor signals a completed drop so sortable feedback
      // can restore the source order when the pointer leaves the list.
      doc.addEventListener(
        'pointerup',
        (event) => {
          if (event.pointerId === pointerId && !accepts(event)) cancel();
        },
        { capture: true, signal },
      );
    }
    doc.addEventListener(
      'visibilitychange',
      () => {
        if (doc.hidden) cancel();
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

  const cancel = () => {
    if (session) sensor.cancel();
  };
  onScopeDispose(() => {
    cancel();
    manager.destroy();
    sources.clear();
  });
  return { bind, start, cancel, manager };
}
