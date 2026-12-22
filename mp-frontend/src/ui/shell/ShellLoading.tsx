// Only the owner of a user action can start workspace progress. A local
// loading state (for example a field fetching its choices) cannot extend it.
export function ShellLoading({ children, foreground }: { children: string; foreground?: boolean }) {
  return <span role="status" data-workspace-progress={foreground || undefined} className="sr-only">{children}</span>
}
