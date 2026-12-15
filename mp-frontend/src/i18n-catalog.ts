import { compileMessage } from '@lingui/message-utils/compileMessage'

// Lingui's development compiler is absent from production bundles. Compile
// the same JSON catalogs once before they reach the formatter in either mode.
export function compileCatalog(labels: Record<string, string>) {
  return Object.fromEntries(Object.entries(labels).map(([key, value]) => [key, compileMessage(value)]))
}
