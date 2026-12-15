import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { request } from '../records'
import type { ExpressionItem } from '../ui/expression'
import { quiet } from './runtime'

const catalog = z.object({
  functions: z.array(z.object({
    name: z.string(), result: z.string(), resultByKind: z.record(z.string(), z.string()).optional(),
    arguments: z.array(z.object({ required: z.boolean(), kinds: z.string().array() })), executors: z.string().array(),
  })),
})

// The function registry is common to all objects. Read it only while an editor
// needs suggestions and keep server execution capabilities authoritative.
export function useExpressionCatalog(enabled: boolean, executor: 'sql' | 'go') {
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'expressions', 'functions'], enabled, staleTime: Infinity,
    queryFn: async ({ signal }) => catalog.parse(await request('expressions/functions', { method: 'GET' }, signal)),
  })
  const functions = result.data?.functions.filter(item => item.executors.includes(executor)) ?? []
  function formulas(label: string, kind?: string): ExpressionItem {
    return { kind: 'group', key: '$functions', label,
      items: functions.filter(item => !kind || item.result === kind || Object.values(item.resultByKind ?? {}).includes(kind))
        .map(item => ({ kind: 'function', key: item.name, label: item.name, palette: 'emerald',
          arity: item.arguments.filter(arg => arg.required).length })) }
  }
  return { formulas, error: result.error, loading: result.isLoading }
}
