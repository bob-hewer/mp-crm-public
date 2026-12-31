import { replaceEqualDeep } from '@tanstack/react-query'
import { RecordRequestError } from '../records'
import type { Grant } from './builder-model'
import { resolveSettings, type ReviewSetting } from './resolve-settings'
import { mergeSettings } from './merge-settings'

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
  for (;;) {
    try {
      return await write(base, draft)
    } catch (error) {
      if (!(error instanceof RecordRequestError && error.status === 409)) throw error
      const latest = await read()
      if (latest.revision === base.revision) throw error
      const remote = index(current(latest))
      const { value, conflicts } = mergeSettings(index(current(base)), index(draft), remote)
      // A decision only authorizes this revision. If it changes before
      // submission, use it as the next baseline and ask only about new edits.
      const next = await resolveSettings(value, conflicts, review)
      if (replaceEqualDeep(remote, next) === remote) return
      draft = flatten(next)
      base = latest
    }
  }
}
