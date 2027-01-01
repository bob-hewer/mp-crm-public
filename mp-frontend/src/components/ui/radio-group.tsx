import { Radio as RadioPrimitive } from "@base-ui/react/radio"
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group"
import { cn } from "cn"

function RadioGroup({ className, ...props }: RadioGroupPrimitive.Props<string>) {
  return (
    <RadioGroupPrimitive
      data-slot="radio-group"
      className={cn("flex flex-wrap gap-3", className)}
      {...props}
    />
  )
}

function RadioGroupItem({ className, markClassName, children, ...props }: RadioPrimitive.Root.Props & { markClassName?: string }) {
  return <RadioPrimitive.Root data-slot="radio-group-item" className={cn(
    "group/radio-group-item peer relative inline-flex outline-none cursor-pointer items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-50", className
  )} {...props}>
    <span className={cn(
      "flex shrink-0 items-center justify-center rounded-full border border-input dark:bg-input/30 group-data-checked/radio-group-item:border-primary group-data-checked/radio-group-item:bg-primary dark:group-data-checked/radio-group-item:bg-primary",
      "group-focus-visible/radio-group-item:border-ring group-focus-visible/radio-group-item:ring-[3px] group-focus-visible/radio-group-item:ring-ring/50",
      markClassName
    )}>
      <RadioPrimitive.Indicator data-slot="radio-group-indicator" className="size-1/2 rounded-full bg-primary-foreground" />
    </span>
    {children}
  </RadioPrimitive.Root>
}

export { RadioGroup, RadioGroupItem }
