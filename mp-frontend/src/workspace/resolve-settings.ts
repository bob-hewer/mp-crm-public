import { EditCancelled, type EditChoice } from '../compare-edit'
import type { SettingConflict } from './merge-settings'

export type ReviewSetting = (conflict: SettingConflict) => Promise<EditChoice>

// Apply decisions to a private copy only. Cancelling even the last question
// leaves the entire original edit available for correction.
export async function resolveSettings<T extends object>(value: T, conflicts: SettingConflict[], review: ReviewSetting) {
  const next = structuredClone(value)
  for (const conflict of conflicts) {
    const choice = await review(conflict)
    if (choice === 'cancel') throw new EditCancelled()
    if (choice !== 'remote') continue
    let parent = next as Record<string, unknown>
    for (const key of conflict.path.slice(0, -1)) parent = parent[key] as Record<string, unknown>
    const key = conflict.path.at(-1)!
    if (conflict.remote === undefined) delete parent[key]
    else parent[key] = conflict.remote
  }
  return next
}
