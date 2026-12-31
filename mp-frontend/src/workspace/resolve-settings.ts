import { EditCancelled, type EditChoice } from '../compare-edit'
import type { SettingConflict } from './merge-settings'

export type ReviewSetting = (conflict: SettingConflict) => Promise<EditChoice>

// Apply decisions to a private copy only. Cancelling even the last question
// leaves the entire original edit available for correction.
export async function resolveSettings<T extends object>(
  value: T, conflicts: SettingConflict[], review: ReviewSetting, mode: 'document' | 'patch' = 'document',
) {
  const next = structuredClone(value)
  for (const conflict of conflicts) {
    const choice = await review(conflict)
    if (choice === 'cancel') throw new EditCancelled()
    if (choice !== 'remote') continue
    let parent = next as Record<string, unknown>
    for (const key of conflict.path.slice(0, -1)) parent = parent[key] as Record<string, unknown>
    const key = conflict.path.at(-1)!
    // An omitted key in a patch keeps the server value. A nested
    // decision still belongs to a complete value with other local edits.
    if (conflict.remote === undefined || mode === 'patch' && conflict.path.length === 1) delete parent[key]
    else Object.defineProperty(parent, key, { value: conflict.remote, enumerable: true, configurable: true, writable: true })
  }
  return next
}
