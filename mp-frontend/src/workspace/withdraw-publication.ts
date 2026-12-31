import { RecordRequestError } from '../records'

type Revision = { revision: number; workingVersion?: number }

// Only a withdrawal may advance our base without replacing unsaved input.
// A failed response can mean the server already committed that transition.
export async function withdrawPublication<T extends Revision>(
  base: Revision, write: () => Promise<T>, read: () => Promise<T>, inactive: (next: T) => boolean,
) {
  try {
    return await write()
  } catch (error) {
    const current = await read()
    if (current.revision === base.revision + 1 && inactive(current) &&
      current.workingVersion === base.workingVersion) return current
    if (current.revision !== base.revision) throw new RecordRequestError(409)
    throw error
  }
}
