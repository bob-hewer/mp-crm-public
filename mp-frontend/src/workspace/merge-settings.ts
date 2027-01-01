import { compareEdit } from '../compare-edit'

export type SettingConflict = { path: string[]; local: unknown; remote: unknown }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Three versions of the same JSON document. Lists are ordered and therefore
// indivisible. A missing member is a deletion, distinct from null or false.
// The caller must resolve all conflicts before writing the returned proposal.
export function mergeSettings<T extends object>(base: T, local: T, remote: T) {
  const conflicts: SettingConflict[] = []
  function visit(base: unknown, local: unknown, remote: unknown, path: string[]): unknown {
    const choice = compareEdit(base, local, remote)
    if (choice === 'remote') return remote
    if (choice === 'local') return local
    // A formula, relation calculation or validation pair is one program.
    // Mixing a new expression with another author's mode changes its meaning.
    const atomic = path.at(-2) === 'settings' && ['formula', 'calculation', 'expressionTemplate', 'pipeline'].includes(path.at(-1)!) ||
      path.at(-2) === 'rules' && path.at(-1) === 'validation'
    if (!atomic && (base === undefined || record(base)) && record(local) && record(remote)) {
      const keys = new Set([...Object.keys(local), ...Object.keys(remote)])
      return Object.fromEntries([...keys].flatMap(key => {
        const next = visit(base && Object.hasOwn(base, key) ? base[key] : undefined,
          Object.hasOwn(local, key) ? local[key] : undefined, Object.hasOwn(remote, key) ? remote[key] : undefined, [...path, key])
        return next === undefined ? [] : [[key, next]]
      }))
    }
    conflicts.push({ path, local, remote })
    return local
  }
  return { value: visit(base, local, remote, []) as T, conflicts }
}
