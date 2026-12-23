import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { request } from '../records'
import type { ExpressionItem } from '../ui/expression'
import { useInputLabels } from './input-labels'
import { quiet } from './runtime'

const catalog = z.object({
  functions: z.array(z.object({
    name: z.string(), result: z.string(), resultByKind: z.record(z.string(), z.string()).optional(),
    arguments: z.array(z.object({
      name: z.string().optional(), variadic: z.boolean().optional(), required: z.boolean(), kinds: z.string().array(),
    })), executors: z.string().array(),
  })),
})

let catalogData: z.infer<typeof catalog> | undefined
let catalogRequest: Promise<z.infer<typeof catalog>> | undefined
async function readCatalog(signal?: AbortSignal) {
  if (catalogData) return catalogData
  if (!catalogRequest) {
    catalogRequest = (async () => {
      const data = catalog.parse(await request('expressions/functions', { method: 'GET' }, signal))
      catalogData = data
      return data
    })().finally(() => {
      catalogRequest = undefined
    })
  }
  return catalogRequest
}

// The function registry is common to all objects. Read it only while an editor
// needs suggestions and keep server execution capabilities authoritative.
export function useExpressionCatalog(enabled: boolean, executor: 'sql' | 'go') {
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'expressions', 'functions'], enabled, staleTime: Infinity,
    queryFn: async ({ signal }) => readCatalog(signal),
  })
  const functions = result.data?.functions.filter(item => item.executors.includes(executor)) ?? []
  const { t } = useInputLabels()
  function formulas(label: string, kind?: string): ExpressionItem {
    return groupFunctions(functions, label, t, kind)
  }
  return { formulas, error: result.error, loading: result.isLoading }
}

const categories = {
  formulaArrays: ['JOIN', 'ANY', 'ALL', 'FIRST', 'LAST', 'COUNT', 'COUNT_DISTINCT', 'COUNTBLANK', 'SUM', 'AVG', 'MIN', 'MAX'],
  formulaStrings: ['CONCAT', 'CONTAINS', 'TRIM', 'REPLACE', 'LEFT', 'RIGHT', 'LENGTH', 'SUBSTRING'],
  formulaMath: ['ABS', 'CEIL', 'FLOOR', 'ROUND', 'POWER', 'MOD'],
  formulaLogic: ['IF', 'AND', 'OR', 'NOT', 'IS_NULL', 'IS_EMPTY'],
  formulaDateTime: ['DURATION', 'TODAY', 'NOW', 'DATE_DIFF', 'DATE_ADD', 'DATE_SUBTRACT'],
  formulaFinance: ['SAME_CURRENCY'],
} as const

type Category = keyof typeof categories | 'formulaOther'
export function groupFunctions(functions: z.infer<typeof catalog>['functions'], label: string,
  translate: (key: Category) => string, kind?: string): ExpressionItem {
  const groups = new Map<Category, ExpressionItem[]>()
  for (const item of functions) {
    if (kind && item.result !== kind && !Object.values(item.resultByKind ?? {}).includes(kind)) continue
    const category = (Object.keys(categories) as (keyof typeof categories)[])
      .find(key => (categories[key] as readonly string[]).includes(item.name)) ?? 'formulaOther'
    const entries = groups.get(category) ?? []
    const signature = '(' + item.arguments.map(arg => {
      const array = arg.kinds.length > 0 && arg.kinds.every(kind => kind.endsWith('[]'))
      const text = arg.kinds.length === 1 && arg.kinds[0] === 'text'
      const name = arg.name === 'value' ? array ? 'array' : text ? 'text' : arg.name ?? 'value' : arg.name ?? 'value'
      return name + (arg.required ? '' : '?') + (arg.variadic ? ', ...' : '')
    }).join(', ') + ')'
    entries.push({ kind: 'function', key: item.name, label: item.name, palette: 'emerald', signature,
      arity: item.arguments.filter(arg => arg.required).length })
    groups.set(category, entries)
  }
  const order: Category[] = [...Object.keys(categories) as (keyof typeof categories)[], 'formulaOther']
  return { kind: 'group', key: '$functions', label, items: order.flatMap(key => {
    const items = groups.get(key)
    return items?.length ? [{ kind: 'group' as const, key, label: translate(key), items }] : []
  }) }
}
