import { useMutation, useQuery } from '@tanstack/react-query'
import { RecordRequestError, request } from '../records'
import { manager, managerCaptions, objectValue, receipt, review, setting, sourceFor, type Manager, type ObjectSummary, type Publication } from './builder-model'
import { catalogWrite } from './catalog-updates'
import { quiet, useSubject } from './runtime'

const path = 'admin/metadata'
const editing = { ...quiet, staleTime: Infinity }

export function useBuilderCatalog({ locale, admin, canManage, generation = 0, enabled, section }: {
  section?: 'catalogs' | 'localization'
  locale: string; admin: boolean; canManage: boolean; generation?: number; enabled: boolean
}) {
  const subject = useSubject()
  return useQuery({
    ...editing, enabled, queryKey: ['crm', 'builder', subject, admin, canManage, generation, section],
    queryFn: async ({ signal }) => manager.parse(await request(section ? path + '/' + section : path, { method: 'GET' }, signal)),
    select: (data: Manager) => managerCaptions(data, locale),
  })
}

// The instance projection can omit authored properties. Read the complete
// instance definition under the separate export grant before editing it.
export function useObjectSource(key: string, revision: string, csrfToken: string, enabled: boolean) {
  const subject = useSubject()
  return useQuery({
    ...editing, enabled, queryKey: ['crm', 'builder', 'source', subject, key, revision],
    queryFn: ({ signal }) => sourceFor(key, csrfToken, signal),
  })
}

export function translationSource(item: ObjectSummary) {
  const property = setting(item, 'translations')
  if (item.instance && property?.editable) return { settings: { translations: objectValue(property.value) } }
}

export function usePublication(key: string, csrfToken: string, onPublished: (object: string, revision: string) => void, translationsOnly = false) {
  return useMutation({
    ...quiet, mutationKey: catalogWrite('options'),
    mutationFn: async (body: Publication) => {
      if (translationsOnly) {
        return receipt.parse(await request(path + '/localization', { method: 'PUT', csrfToken, body: {
          revision: body.revision, object: key, translations: body.objects[key].settings?.translations ?? {},
        } }))
      }
      // Deletion must actually retire the object. A protection policy can
      // ignore this flag, so check the candidate before writing anything.
      if (body.objects[key].settings?.deleted === true) {
        const result = review.parse(await request(path + '/preview', { method: 'POST', csrfToken, body }))
        const proposed = result.objects.find(obj => obj.key === key)
        if (!proposed || result.revision !== body.revision || result.candidate === body.revision ||
          setting(proposed, 'deleted')?.value !== true) throw new RecordRequestError(409)
      }
      return receipt.parse(await request(path, { method: 'POST', csrfToken, body }))
    },
    onSuccess: ({ revision }, body) => {
      const settings = body.objects[key].settings
      return onPublished(settings?.archived === true || settings?.deleted === true ? '' : key, revision)
    },
  })
}
