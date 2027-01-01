import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox"
import { IconCheck } from "@tabler/icons-react"
import type { ReactNode } from "react"
import { cn } from "cn"

// The glyph and caption share one native button and one focus stop.
function Checkbox({ children, mark, markClassName, className, ...props }: CheckboxPrimitive.Root.Props & {
  mark?: ReactNode
  markClassName?: string
}) {
  return <CheckboxPrimitive.Root data-slot="checkbox" className={cn(
    "peer group/choice relative inline-flex outline-none shrink-0 cursor-pointer items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-50", className
  )} {...props}>
    <span className={cn(
      "grid shrink-0 place-items-center rounded-[6px] border border-input motion-safe:transition-colors dark:bg-input/30 group-data-checked/choice:border-primary group-data-checked/choice:bg-primary group-data-checked/choice:text-primary-foreground group-data-indeterminate/choice:bg-primary group-data-indeterminate/choice:text-primary-foreground dark:group-data-checked/choice:bg-primary",
      "group-focus-visible/choice:border-ring group-focus-visible/choice:ring-[3px] group-focus-visible/choice:ring-ring/50",
      markClassName
    )}>
      <CheckboxPrimitive.Indicator data-slot="checkbox-indicator" className="grid size-full place-content-center text-current [&>svg]:size-full">
        {mark ?? <IconCheck />}
      </CheckboxPrimitive.Indicator>
    </span>
    {children}
  </CheckboxPrimitive.Root>
}

export { Checkbox }
