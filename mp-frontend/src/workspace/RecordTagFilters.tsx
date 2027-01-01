import { IconX } from '@tabler/icons-react'
import { createContext, useContext, useLayoutEffect } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { Tag } from '../ui/Tag'
import { tagLabel } from '../ui/catalog-model'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { searchLabels } from '../ui/shell/search-data'
import { conjunction, terms } from './filter-model'
import { useLabels, type Screen } from './runtime'
import { useTagCatalog } from './tag-catalog'

export type TagRequest = { object: string; key: string }
export const RecordTagNavigation = createContext<{
  request?: TagRequest
  consume: (request: TagRequest) => void
  showAll: (key: string, label: string) => void
} | undefined>(undefined)

export type TagSelection = { keys: string[]; table?: string }

// Keep tag keys separate from the editable predicate. Splitting a nested OR
// into independent chips would change its meaning on the next removal.
export function useRecordTagFilters({ schema, dark, active, selected, change }: Pick<Screen, 'schema' | 'dark'> & {
  active: string; selected?: TagSelection; change: (value?: TagSelection) => void
}) {
  const { t, action, i18n } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const navigation = useContext(RecordTagNavigation)
  const request = navigation?.request?.object === schema.object ? navigation.request : undefined
  const keys = selected?.keys ?? []
  const current = request ? { keys: keys.includes(request.key) ? keys : [...keys, request.key], table: active } : selected
  const field = schema.tagField
  const available = !!field && !!schema.fields[field]?.attributes.length
  const tags = useTagCatalog(!!current && available)
  useLayoutEffect(() => {
    if (!request) return
    change(current)
    navigation?.consume(request)
  }, [request])
  if (!current) return
  const options = new Map(tags.data?.items.map(item => [item.key, item]))
  const missing = !available || !tags.isSuccess || current.keys.some(key => !options.has(key))
  const blocked = missing ? available && tags.isPending ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
    <div className="shell-inset flex items-center gap-2">
      <Alert tone="error" dark={dark} title={t('missingFilter')} />
      <ButtonControl label={t('resetFilters')} appearance={action} onClick={() => change()} />
    </div> : undefined
  const toolbar = current.keys.map(key => {
    const option = options.get(key)
    if (!option) return null
    const label = tagLabel(option, locale)
    const remaining = current.keys.filter(item => item !== key)
    return <div key={key} className="flex max-w-full items-center gap-1">
      <Tag shape="badge" appearance={{ ...action, tone: 'accent', variant: 'soft' }} accent={option.color} label={label}
        trailingAction={{ label: t('remove') + ' · ' + label, icon: <IconX />,
          onClick: () => change(remaining.length ? { ...current, keys: remaining } : undefined) }} />
      <ButtonControl appearance={action} label={searchLabels(locale)('showAll')} onClick={() => navigation?.showAll(key, label)} />
    </div>
  })
  return { table: current.table === active, blocked, toolbar, combine: (filter?: object) =>
    conjunction([...terms(filter), ...current.keys.map(value => ({ field, op: 'contains', value }))]) }
}
