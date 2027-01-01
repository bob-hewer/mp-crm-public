import { Popover as PopoverPrimitive } from "@base-ui/react/popover"
import { cn } from "cn"

export function Popover({ ...props }: PopoverPrimitive.Root.Props) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />
}

export function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

// Fields supply their own anchor, portal and layout. Screen popovers use PopoverPanel.
export const popoverSurface = "origin-(--transform-origin) rounded-2xl bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/5 dark:ring-foreground/10 outline-hidden motion-safe:duration-100 motion-safe:data-open:animate-in data-open:fade-in-0"

export function PopoverContent({ className, ...props }: PopoverPrimitive.Popup.Props) {
  return <PopoverPrimitive.Popup data-slot="popover-content" className={cn(popoverSurface, className)} {...props} />
}

export function PopoverPanel({
  container,
  align = "center",
  className,
  ...props
}: PopoverPrimitive.Popup.Props & {
  container?: PopoverPrimitive.Portal.Props["container"]
  align?: PopoverPrimitive.Positioner.Props["align"]
}) {
  return (
    <PopoverPrimitive.Portal container={container}>
      <PopoverPrimitive.Positioner align={align} sideOffset={4} collisionPadding={8} className="isolate z-20">
        <PopoverContent
          className={cn("flex max-h-(--available-height) w-72 max-w-(--available-width) flex-col gap-4 overflow-auto p-4 text-sm", className)}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  )
}
