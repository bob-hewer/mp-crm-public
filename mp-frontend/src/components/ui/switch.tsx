import { Switch as SwitchPrimitive } from "@base-ui/react/switch"
import { cn } from "cn"

function Switch({ className, children, size = "default", ...props }: SwitchPrimitive.Root.Props & { size?: "sm" | "default" }) {
  return <SwitchPrimitive.Root data-slot="switch" data-size={size} className={cn(
    "peer group/switch relative inline-flex outline-none shrink-0 cursor-pointer items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-50", className
  )} {...props}>
    <span className={cn(
      "inline-flex shrink-0 items-center rounded-full border border-transparent bg-input motion-safe:transition-colors group-data-checked/switch:bg-primary dark:group-data-unchecked/switch:bg-input/80",
      "group-focus-visible/switch:border-ring group-focus-visible/switch:ring-[3px] group-focus-visible/switch:ring-ring/50",
      size === "sm" ? "h-[14px] w-6" : "h-[18.4px] w-8"
    )}>
      <SwitchPrimitive.Thumb data-slot="switch-thumb"
        className="pointer-events-none block rounded-full bg-background ring-0 motion-safe:transition-transform group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3 group-data-[size=default]/switch:data-checked:translate-x-[calc(100%-2px)] group-data-[size=sm]/switch:data-checked:translate-x-[calc(100%-2px)] dark:data-checked:bg-primary-foreground group-data-[size=default]/switch:data-unchecked:translate-x-0 group-data-[size=sm]/switch:data-unchecked:translate-x-0 dark:data-unchecked:bg-foreground" />
    </span>
    {children}
  </SwitchPrimitive.Root>
}

export { Switch }
