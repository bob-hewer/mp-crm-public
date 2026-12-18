import { useQuery, type QueryClient } from '@tanstack/react-query'
import { createContext } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { quiet, useSubject } from './runtime'

export const tagCatalog = z.object({
  version: z.int().nonnegative(),
  items: z.array(z.object({
    key: z.string().min(1), label: z.string().min(1), color: z.string(),
    icon: z.string().optional(), labels: z.object({ ru: z.string().optional(), en: z.string().optional() }).optional(),
    active: z.boolean(), description: z.string().optional(),
  })).max(1000),
})
export type TagCatalog = z.infer<typeof tagCatalog>
export type TagOption = TagCatalog['items'][number]
export const TagCatalogAdmin = createContext(false)

export async function saveTagCatalog(csrfToken: string, version: number, items: TagOption[]) {
  return tagCatalog.parse(await request('tags', { method: 'PUT', csrfToken, body: { version, items } }))
}

export function tagCatalogKey(subjectId?: string) {
  return ['crm', 'tags', subjectId] as const
}

export function useTagCatalog(enabled = true) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled, queryKey: tagCatalogKey(subject),
    queryFn: async ({ signal }) => tagCatalog.parse(await request('tags', { method: 'GET' }, signal)),
  })
}

// A card can add a tag while an older read or a settings save is still in flight.
export async function storeTagCatalog(client: QueryClient, subjectId: string | undefined, next: TagCatalog) {
  const key = tagCatalogKey(subjectId)
  await client.cancelQueries({ queryKey: key, exact: true })
  client.setQueryData<TagCatalog>(key, previous =>
    previous && previous.version > next.version ? previous : tagCatalog.parse(next))
}
