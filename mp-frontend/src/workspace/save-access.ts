import type { Grant } from './builder-model'
import type { ReviewSetting } from './resolve-settings'
import { saveRevision } from './save-settings'

type Edit<D> = { definition: D; policies: Record<string, Grant[]> }
type Options<S, D> = {
  base: S
  draft: Edit<D>
  current: (snapshot: S) => Edit<D>
  read: () => Promise<S>
  write: (snapshot: S, next: Edit<D>) => Promise<void>
  review: ReviewSetting
}

// Reordering rows is not a permission change. A legacy action can have
// several grants with coupled field and attribute limits. Keep those atomic.
function index<D>({ definition, policies }: Edit<D>) {
  const indexed = Object.entries(policies).map(([key, grants]) => {
    const groups: Record<string, Grant[]> = {}
    for (const grant of grants) {
      const id = grant.roleId + '/' + grant.action
      const group = groups[id] ??= []
      group.push(grant)
    }
    return [key, Object.fromEntries(Object.entries(groups).map(([id, group]) => [
      id, group.length === 1 ? { ...group[0], fieldAccess: group[0].fieldAccess ?? {} } : group,
    ]))] as const
  })
  return { definition, policies: Object.fromEntries(indexed) }
}

function flatten<D>({ definition, policies }: ReturnType<typeof index<D>>): Edit<D> {
  return { definition, policies: Object.fromEntries(Object.entries(policies).map(([key, rows]) => [
    key, Object.values(rows).flatMap(row => {
      if (Array.isArray(row)) return row
      const { fieldAccess, ...grant } = row
      return Object.keys(fieldAccess).length ? row : grant
    }),
  ])) }
}

export async function saveAccess<S extends { revision: string }, D extends object>(
  { base, draft, current, read, write, review }: Options<S, D>,
) {
  const proposal = index(draft)
  return saveRevision({ base, proposal, read, review, current: snapshot => index(current(snapshot)),
    // Preserve the original ordering and explicit empty grants until a rebase.
    write: (snapshot, next) => write(snapshot, next === proposal ? draft : flatten(next)),
    unchanged: () => undefined })
}
