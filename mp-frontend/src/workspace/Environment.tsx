import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useLocalSearch } from './local-search'
import { quiet, useLabels, useSubject } from './runtime'

const variable = z.strictObject({
  name: z.string(), source: z.enum(['default', 'file', 'process', 'argument']),
  apply: z.enum(['restart', 'deployment', 'address']), pending: z.null(),
  unit: z.enum(['minutes', 'attempts', 'MiB']).optional(),
})
const variables = z.union([
  variable.extend({ value: z.string(), default: z.string() }),
  variable.extend({ configured: z.boolean() }),
]).array()
type Variable = z.infer<typeof variables>[number]

const emptyValues: Record<string, string> = {
  WORKFLOW_HTTP_ORIGINS: 'disabled', HTTP_TRUSTED_PROXY: 'directPeer',
  MPCRM_ENV_FILE: 'discovery', COMPOSE_FILE: 'discovery',
  XDG_STATE_HOME: 'stateHome', XDG_RUNTIME_DIR: 'temporary',
  SSL_CERT_FILE: 'trustStore', SSL_CERT_DIR: 'trustStore',
}

export function Environment({ dark }: { dark: boolean }) {
  const { i18n, action, problem, t } = useLabels(dark)
  const [search] = useLocalSearch('environment')
  const subject = useSubject()
  const label = (key: string) => i18n._('environment.' + key)
  const query = useQuery({
    ...quiet, queryKey: ['crm', 'environment', subject],
    queryFn: async ({ signal }) => variables.parse(await request('admin/environment', { method: 'GET' }, signal)),
  })
  if (query.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
  if (query.isError) return <div className="grid justify-items-start gap-2">
    <Alert dark={dark} tone="error" title={problem(query.error)} />
    <ButtonControl appearance={action} label={t('reload')} onClick={() => void query.refetch()} />
  </div>

  function value(item: Variable, key: 'default' | 'value') {
    if ('configured' in item) {
      if (key === 'default') return label('none')
      return label(item.configured ? 'configured' : 'absent')
    }
    if (item[key] === '') return label(emptyValues[item.name] ?? 'none')
    return <span className="block min-w-24 max-w-64 whitespace-pre-wrap wrap-anywhere">
      {item[key]}{item.unit && ' ' + label(item.unit)}
    </span>
  }
  const term = search.trim().toLowerCase()
  const rows = query.data.filter(row => row.name.toLowerCase().includes(term) || label(row.name).toLowerCase().includes(term))
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto px-2.5 py-1.25">
    <RecordTable label={i18n._('settings.environment')} emptyLabel={label('empty')} data={rows} rowId={row => row.name}
      columns={[
        { id: 'name', header: label('name'), cell: ({ row }) => <div className="min-w-56 max-w-80 whitespace-normal wrap-anywhere">
          <code className="text-xs font-semibold">{row.original.name}</code>
          <p className="mt-1 text-muted">{label(row.original.name)}</p>
        </div> },
        { id: 'current', header: label('current'), cell: ({ row }) => value(row.original, 'value') },
        { id: 'source', header: label('source'), cell: ({ row }) => label(row.original.source) },
        { id: 'default', header: label('default'), cell: ({ row }) => value(row.original, 'default') },
        { id: 'pending', header: label('pending'), cell: ({ row }) => row.original.pending ?? label('none') },
        { id: 'apply', header: label('apply'), cell: ({ row }) =>
          <span className="block min-w-28 max-w-44 whitespace-normal">{label(row.original.apply)}</span> },
      ]} />
  </div>
}
