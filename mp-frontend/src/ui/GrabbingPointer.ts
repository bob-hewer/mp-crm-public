import { PointerSensor, type useDraggable } from '@dnd-kit/react'

// Sortable surfaces grab on press. Menu links remain clickable until activation.
export class GrabbingPointer extends PointerSensor {
  protected grabOnPress = true
  private root?: HTMLElement

  protected override handlePointerDown(
    event: PointerEvent, source: ReturnType<typeof useDraggable>['draggable'], options?: typeof PointerSensor.defaults,
  ) {
    if (!(event.target instanceof Element)) return
    super.handlePointerDown(event, source, options)
    if (!this.controller || this.root) return
    this.root = event.target.ownerDocument.documentElement
    if (this.grabOnPress) this.root.setAttribute('data-pointer-grabbing', '')
    this.root.ownerDocument.defaultView?.addEventListener('blur', this.handleCancel)
  }

  protected override handleStart(source: ReturnType<typeof useDraggable>['draggable'], event: PointerEvent) {
    super.handleStart(source, event)
    if (!this.manager.dragOperation.status.idle) this.root?.setAttribute('data-pointer-grabbing', '')
  }

  protected override cleanup() {
    this.root?.ownerDocument.defaultView?.removeEventListener('blur', this.handleCancel)
    this.root?.removeAttribute('data-pointer-grabbing')
    this.root = undefined
    super.cleanup()
  }
}
