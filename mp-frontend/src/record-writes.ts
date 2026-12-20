import type { RecordRow } from './records'

// A table and card can both receive the committed revision before or after
// the HTTP response in this tab. Only mounted readers retain a receipt.
export type RecordWrite = {
  object: string
  id: string
  version: number
  attributes: string[]
  confirmed: Promise<RecordRow | undefined>
}

type Listener = (write: RecordWrite) => void
const listeners = new Set<Listener>()

export function observeRecordWrites(listener: Listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function beginWrite(object: string, id: string, version: number, attributes: string[]) {
  let resolve!: (row?: RecordRow) => void
  const confirmed = new Promise<RecordRow | undefined>(done => { resolve = done })
  const write = { object, id, version, attributes, confirmed }
  for (const listener of listeners) listener(write)
  return resolve
}

export async function trackWrite(source: { object: string; id: string; version: number }, attributes: string[],
  run: () => Promise<RecordRow>) {
  const finish = beginWrite(source.object, source.id, source.version, attributes)
  let saved: RecordRow | undefined
  try {
    saved = await run()
    return saved
  } finally {
    finish(saved)
  }
}
