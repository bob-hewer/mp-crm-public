import { PointerSensor, type useDraggable } from '@dnd-kit/react'

// Show the closed hand as soon as the sensor accepts a press, including the
// interval before activation. Once dragging, dnd-kit captures on document.body.
export class GrabbingPointer extends PointerSensor {
  private root?: HTMLElement

  protected override handlePointerDown(
    event: PointerEvent, source: ReturnType<typeof useDraggable>['draggable'], options?: typeof PointerSensor.defaults,
  ) {
    if (!(event.target instanceof Element)) return
    super.handlePointerDown(event, source, options)
    if (!this.controller || this.root) return
    this.root = event.target.ownerDocument.documentElement
    this.root.setAttribute('data-pointer-grabbing', '')
    this.root.ownerDocument.defaultView?.addEventListener('blur', this.handleCancel)
  }

  protected override cleanup() {
    this.root?.ownerDocument.defaultView?.removeEventListener('blur', this.handleCancel)
    this.root?.removeAttribute('data-pointer-grabbing')
    this.root = undefined
    super.cleanup()
  }
}
