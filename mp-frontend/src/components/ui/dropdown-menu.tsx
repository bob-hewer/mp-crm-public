import { Menu as MenuPrimitive } from "@base-ui/react/menu"
import { expansionOffsets, MenuDots, type Ellipsis } from "./menu-expansion"
import { cn } from "cn"
import { IconCheck, IconChevronRight } from "@tabler/icons-react"

// Keep single-line commands at 32px. Wrapped labels can still grow.
export const menuRow = "flex min-h-8 cursor-pointer items-center gap-2.5 rounded-xl px-3 py-1 text-[15px] leading-5 outline-hidden select-none focus:bg-maia-accent focus:text-accent-foreground data-inset:pl-9.5 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"

// Color and icon pickers keep their popover semantics and use the same Maia surface.
export const menuSurface = "max-h-(--available-height) origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-2xl bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/5 outline-none dark:ring-foreground/10 menu-surface data-closed:hidden"

function DropdownMenu({ ...props }: MenuPrimitive.Root.Props) {
  return <MenuPrimitive.Root data-slot="dropdown-menu" {...props} />
}

function DropdownMenuTrigger({ ...props }: MenuPrimitive.Trigger.Props) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />
}

function DropdownMenuContent({
  container,
  align = "start",
  alignOffset = 0,
  side = "bottom",
  sideOffset = side === "right" || side === "left" ? 8 : 4,
  expandFrom,
  children,
  className,
  ...props
}: MenuPrimitive.Popup.Props & { container?: MenuPrimitive.Portal.Props["container"]; expandFrom?: Ellipsis } &
  Pick<
    MenuPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset"
  >) {
  return (
    <MenuPrimitive.Portal container={container}>
      <MenuPrimitive.Positioner
        data-slot="dropdown-menu-positioner"
        className="isolate z-30 outline-none"
        collisionPadding={8}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        {...(expandFrom && expansionOffsets)}
      >
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          data-expanding-menu={expandFrom}
          render={expandFrom ? (attributes, state) =>
            <div {...attributes} inert={!state.open} aria-hidden={!state.open || undefined} /> : undefined}
          className={cn(menuSurface, "w-max min-w-(--anchor-width) max-w-(--available-width)", expandFrom && "relative", className)}
          {...props}
        >
          {expandFrom && <MenuDots />}
          {children}
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        menuRow,
        "group/dropdown-menu-item relative not-data-[variant=destructive]:focus:**:text-accent-foreground data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-[variant=destructive]:*:[svg]:text-destructive",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSub({ onOpenChange, ...props }: MenuPrimitive.SubmenuRoot.Props) {
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} onOpenChange={(open, details) => {
    // Expansion can place a submenu under a stationary pointer. Base UI also
    // listens for mouse movement, which is the intended hover in this case.
    if (open && details.reason === "trigger-hover" && details.event.type === "mouseenter" &&
      details.trigger?.closest("[data-expanding-menu]")) {
      details.cancel()
      return
    }
    onOpenChange?.(open, details)
    // Restore focus before a second Escape can reach the enclosing dialog
    // during the gap between the submenu hiding and its unmount.
    if (!open && details.reason === "escape-key" && !details.isCanceled && details.trigger instanceof HTMLElement) {
      details.trigger.focus({ preventScroll: true })
    }
  }} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        menuRow,
        "not-data-[variant=destructive]:focus:**:text-accent-foreground data-popup-open:bg-maia-accent data-popup-open:text-accent-foreground data-open:bg-maia-accent data-open:text-accent-foreground",
        className
      )}
      {...props}
    >
      {children}
      <IconChevronRight className="ml-auto" />
    </MenuPrimitive.SubmenuTrigger>
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: MenuPrimitive.Separator.Props) {
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("-mx-1 my-1 h-px bg-border/50", className)}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: MenuPrimitive.CheckboxItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      data-inset={inset}
      className={cn(
        menuRow,
        "relative pr-8 pl-3 focus:**:text-accent-foreground",
        className
      )}
      checked={checked}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <MenuPrimitive.CheckboxItemIndicator>
          <IconCheck aria-hidden />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
  return (
    <MenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  )
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: MenuPrimitive.RadioItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      className={cn(
        menuRow,
        "relative pr-8 pl-3 focus:**:text-accent-foreground",
        className
      )}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <MenuPrimitive.RadioItemIndicator>
          <IconCheck aria-hidden />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  )
}

export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
}
