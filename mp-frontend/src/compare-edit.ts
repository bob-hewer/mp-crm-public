import { replaceEqualDeep } from '@tanstack/react-query'

// Each participant submits a whole logical value, including ordered arrays,
// compound fields and explicit nulls. Only independent changes can be merged.
export function compareEdit(base: unknown, local: unknown, remote: unknown) {
  if (replaceEqualDeep(base, local) === base || replaceEqualDeep(local, remote) === local) return 'remote'
  if (replaceEqualDeep(base, remote) === base) return 'local'
  return 'conflict'
}

export type EditChoice = 'local' | 'remote' | 'cancel'
export type EditConflict = { label?: string; path?: string[]; local: unknown; remote: unknown }
export type ChooseEdit = (conflict: EditConflict) => Promise<EditChoice>
export class EditCancelled extends Error {}
