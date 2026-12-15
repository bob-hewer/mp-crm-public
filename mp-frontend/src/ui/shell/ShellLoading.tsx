// Announce pending work immediately, but avoid flashing a label for a fast
// selection. Calendar updates must not resize the mounted grid.
export function ShellLoading({ children, overlay = false }: { children: string; overlay?: boolean }) {
  const placement = overlay ? 'pointer-events-none absolute inset-x-0 bottom-2 z-10 mx-auto w-fit rounded bg-surface px-2' : 'm-auto'
  return <span role="status" className={`${placement} text-sm text-muted transition-opacity delay-150 duration-100 motion-reduce:duration-0 starting:opacity-0`}>
    {children}
  </span>
}
