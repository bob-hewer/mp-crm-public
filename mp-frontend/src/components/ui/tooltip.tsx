import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip"
import { cn } from "cn"

function Tooltip({ ...props }: TooltipPrimitive.Root.Props) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

function TooltipTrigger({ ...props }: TooltipPrimitive.Trigger.Props) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

// Hint manages the portal, overflow measurements and pinned field diagnostics.
function TooltipContent({ className, ...props }: TooltipPrimitive.Popup.Props) {
  return <TooltipPrimitive.Popup data-slot="tooltip-content" className={cn(
    "w-fit max-w-xs origin-(--transform-origin) rounded-2xl bg-foreground px-3 py-1.5 text-xs text-background data-closed:hidden",
    className
  )} {...props} />
}

export { Tooltip, TooltipTrigger, TooltipContent }
