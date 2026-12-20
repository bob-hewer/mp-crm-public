import { availableReferences, stepLocations, triggerId, type Binding, type Definition, type Draft, type Location } from './workflow-model'

export function draftFromTemplate(source: Definition, label: string): Draft {
  const definition = structuredClone(source)
  definition.label = label
  if (definition.trigger?.webhookKey) {
    delete definition.trigger.webhookKey
    definition.draftTrigger = 'webhook'
  }
  for (const [name, { graph, step, inherited }] of stepLocations(definition)) {
    delete step.destination
    if (step.kind !== 'http') continue
    const refs = new Set(availableReferences({ ...definition, ...graph }, name, inherited))
    // Literals and expressions can contain credentials. An empty JSON editor
    // persists as an unfinished binding, so it cannot silently send a blank value.
    function clean(binding: Binding): Binding {
      // The editor also offers .id and .ids for fixed-target relations.
      if ('ref' in binding && (refs.has(binding.ref) || refs.has(binding.ref.replace(/\.ids?$/, '')))) return binding
      return { json: '' }
    }
    const cleanMap = (bindings: Record<string, Binding>) =>
      Object.fromEntries(Object.entries(bindings).map(([key, value]) => [key, clean(value)]))
    const cleanEntry = ({ key, value }: { key: Binding; value: Binding }) => ({ key: clean(key), value: clean(value) })
    if (step.with) step.with = cleanMap(step.with)
    const http = step.http
    if (!http) continue
    // Copy request structure explicitly. Addresses and raw text stay with the source.
    step.http = {
      method: http.method, timeoutSeconds: http.timeoutSeconds,
      ...'bodyMode' in http ? { bodyMode: http.bodyMode } : {},
      ...'bodyFields' in http ? { bodyFields: http.bodyFields } : {},
      body: http.body && clean(http.body), headers: http.headers && cleanMap(http.headers),
      bodyEntries: http.bodyEntries?.map(cleanEntry), headerEntries: http.headerEntries?.map(cleanEntry),
    }
  }
  return { revision: 0, published: 0, definition }
}

function unfinished(binding: Binding) {
  return 'json' in binding && !binding.json.trim() || 'expression' in binding && !binding.expression.trim()
}

function unfinishedEntry(entry: { key: Binding; value: Binding }) {
  return unfinished(entry.key) || unfinished(entry.value)
}

// Derive the reminders from the editable draft so they survive save and reload.
export function missingIntegrations(locations: Map<string, Location>, webhook: boolean) {
  const missing = new Map<string, string[]>()
  if (webhook) missing.set(triggerId, ['pickKey'])
  for (const [id, { step }] of locations) {
    if (step.kind !== 'http') continue
    const { http = {} } = step
    const fields: string[] = []
    if (http.method) {
      if (!http.origin) fields.push('httpOrigin')
      if (!http.url || unfinished(http.url) || 'literal' in http.url && !http.url.literal.trim()) fields.push('httpURL')
    } else if (!step.destination) fields.push('pickDestination')
    if (Object.values(http.headers ?? {}).some(unfinished) || http.headerEntries?.some(unfinishedEntry)) {
      fields.push('missingHeaders')
    }
    if (http.body && unfinished(http.body) || http.bodyEntries?.some(unfinishedEntry) || Object.values(step.with ?? {}).some(unfinished) ||
      'bodyMode' in http && http.bodyMode === 'raw' && !('rawBody' in http && http.rawBody)) fields.push('httpBodyMode')
    if (fields.length) missing.set(id, fields)
  }
  return missing
}
