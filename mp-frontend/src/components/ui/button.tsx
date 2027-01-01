import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-4xl border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap motion-safe:transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 motion-safe:active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-border bg-input/30 hover:bg-input/50 hover:text-foreground aria-expanded:bg-maia-muted aria-expanded:text-foreground",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-maia-muted hover:text-foreground aria-expanded:bg-maia-muted aria-expanded:text-foreground dark:hover:bg-maia-muted/50",
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "pill-action [--button-height:--spacing(9)] h-9 gap-1.5",
        xs: "pill-action [--button-height:--spacing(6)] h-6 gap-1 text-xs [&_svg:not([class*='size-'])]:size-3",
        sm: "pill-action [--button-height:--spacing(8)] h-8 gap-1",
        lg: "pill-action [--button-height:--spacing(10)] h-10 gap-1.5",
        icon: "icon-action [--button-height:--spacing(9)] size-9",
        "icon-xs": "icon-action [--button-height:--spacing(6)] size-6 [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "icon-action [--button-height:--spacing(8)] size-8",
        "icon-lg": "icon-action [--button-height:--spacing(10)] size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<typeof ButtonPrimitive> & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={state => cn(buttonVariants({ variant, size }), typeof className === 'function' ? className(state) : className)}
      {...props}
    />
  )
}

export { Button, buttonVariants }
