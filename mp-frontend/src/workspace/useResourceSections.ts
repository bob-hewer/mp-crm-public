import { useQuery } from '@tanstack/react-query'
import { queryRecords, RecordRequestError, type RecordRow } from '../records'
import { quiet, useSubject } from './runtime'

// The task menu and booking choices share the actor's visible categories.
export function useResourceSections(csrfToken: string, enabled: boolean) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled, queryKey: ['crm', 'planning', 'sections', subject], staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const result = new Map<string, RecordRow>()
      const cursors = new Set<string>()
      let cursor: string | undefined
      // Avoid loading the inverse collection of every resource for a menu.
      // Older catalogs and scoped roles may expose fewer fields.
      let fields: string[] | undefined = ['name', 'kind', 'requiresPresence', 'wipLimit']
      const readPage = () => queryRecords('ResourceSection', {
        cursor, fields, limit: 200, includeAvatar: false, includeCover: false,
      }, csrfToken, signal)
      do {
        const page = await readPage().catch(error => {
          if (cursor || !(error instanceof RecordRequestError) || ![400, 403, 422].includes(error.status)) throw error
          fields = undefined
          return readPage()
        })
        for (const row of page.items) result.set(row.id, row)
        cursor = page.nextCursor
        if (cursor && cursors.has(cursor)) throw new RecordRequestError(409)
        if (cursor) cursors.add(cursor)
      } while (cursor)
      return result
    },
  })
}

export function sectionIdOf(resource: RecordRow) {
  const id = resource.values.sectionId
  return typeof id === 'string' && resource.relationAccess?.section?.canOpen &&
    resource.ruleStates?.section?.visible !== false ? id : undefined
}

export function categoryOf(resource: RecordRow, sections?: ReadonlyMap<string, RecordRow>) {
  const id = sectionIdOf(resource)
  return id ? sections?.get(id) : undefined
}

export function isWipOnly(resource: RecordRow, sections?: ReadonlyMap<string, RecordRow>) {
  const section = categoryOf(resource, sections)
  return resource.values.kind === 'person' && section?.ruleStates?.requiresPresence?.visible !== false &&
    section?.values.requiresPresence === false
}

// A category sets the default and ceiling for each member independently.
export function resourceLimit(resource: RecordRow, sections?: ReadonlyMap<string, RecordRow>) {
  const section = categoryOf(resource, sections)
  const key = isWipOnly(resource, sections) ? 'taskWipLimit' : 'wipLimit'
  const own = resource.ruleStates?.[key]?.visible !== false ? resource.values[key] : undefined
  const category = section?.ruleStates?.wipLimit?.visible !== false ? section?.values.wipLimit : undefined
  if (typeof category !== 'number') return typeof own === 'number' ? own : undefined
  return typeof own === 'number' ? Math.min(own, category) : category
}

export function categoryName(section: RecordRow) {
  const name = section.ruleStates?.name?.visible !== false && typeof section.values.name === 'string' && section.values.name
  return name || section.id
}

export function resourceName(resource: RecordRow, sections?: ReadonlyMap<string, RecordRow>) {
  const section = categoryOf(resource, sections)
  const name = resource.ruleStates?.name?.visible !== false && typeof resource.values.name === 'string' && resource.values.name
  return [section && categoryName(section), name || resource.id].filter(Boolean).join(' · ')
}
