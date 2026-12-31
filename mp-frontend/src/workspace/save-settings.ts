import { replaceEqualDeep } from '@tanstack/react-query'
import { type ChooseEdit } from '../compare-edit'
import { RecordRequestError } from '../records'
import { mergeSettings } from './merge-settings'
import { resolveSettings } from './resolve-settings'

// A rejected write has no effect. Rebuild the whole document on the
// accepted version and submit it with the same optimistic check each time.
type Revision = { revision: string } | { version: number }
const version = (data: Revision) => 'version' in data ? data.version : data.revision

export async function saveSettings<T extends Revision, Result>(
  base: T, proposal: T, choose: ChooseEdit, read: () => Promise<T>,
  write: (next: T) => Promise<Result>, unchanged: (latest: T) => Result,
) {
  for (;;) {
    try {
      return await write(proposal)
    } catch (error) {
      if (!(error instanceof RecordRequestError) || error.status !== 409) throw error
      const latest = await read()
      if (version(base) === version(latest)) throw error
      const merged = mergeSettings(base, proposal, latest)
      proposal = await resolveSettings(merged.value, merged.conflicts,
        ({ path, local, remote }) => choose({ label: path.join(' · '), local, remote }))
      if (replaceEqualDeep(latest, proposal) === latest) return unchanged(latest)
      base = latest
    }
  }
}
