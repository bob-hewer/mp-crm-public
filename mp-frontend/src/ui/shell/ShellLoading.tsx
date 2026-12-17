// Keep pending states available to assistive technology without displacing
// content or flashing text during navigation and background refreshes.
export function ShellLoading({ children }: { children: string }) {
  return <span role="status" data-shell-loading="" className="sr-only">{children}</span>
}
