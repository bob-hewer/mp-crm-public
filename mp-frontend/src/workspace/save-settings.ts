import { replaceEqualDeep } from '@tanstack/react-query'
import type { ChooseEdit } from '../compare-edit'
import { RecordRequestError } from '../records'
import { mergeSettings } from './merge-settings'
import { resolveSettings, type ReviewSetting } from './resolve-settings'

type Revision = { revision: string } | { version: number }
const version = (data: Revision) => 'version' in data ? data.version : data.revision

type Options<S, D, Result> = {
  base: S
  proposal: D
  current: (snapshot: S) => D
  read: () => Promise<S>
  write: (snapshot: S, next: D) => Promise<Result>
  review: ReviewSetting
  unchanged: (latest: S) => Result
}

// A decision only authorizes the reviewed revision. If a concurrent
// submission wins again, compare the rebased proposal with the new edits.
export async function saveRevision<S extends Revision, D extends object, Result>(
  { base, proposal, current, read, write, review, unchanged }: Options<S, D, Result>,
) {
  for (;;) {
    try {
      return await write(base, proposal)
    } catch (error) {
      if (!(error instanceof RecordRequestError) || error.status !== 409) throw error
      const latest = await read()
      if (version(base) === version(latest)) throw error
      const remote = current(latest)
      const { value, conflicts } = mergeSettings(current(base), proposal, remote)
      proposal = await resolveSettings(value, conflicts, review)
      if (replaceEqualDeep(remote, proposal) === remote) return unchanged(latest)
      base = latest
    }
  }
}

export function saveSettings<T extends Revision, Result>(
  base: T, proposal: T, choose: ChooseEdit, read: () => Promise<T>,
  write: (next: T) => Promise<Result>, unchanged: (latest: T) => Result,
) {
  return saveRevision({ base, proposal, read, review: choose, unchanged,
    current: snapshot => snapshot, write: (_, next) => write(next) })
}
