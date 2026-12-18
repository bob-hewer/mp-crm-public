import { useQuery } from '@tanstack/react-query'
import { Alert } from '../ui/feedback/Feedback'
import { ButtonControl } from '../ui/ActionControls'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { DashboardWidget } from './DashboardWidget'
import { cardLinks } from './dashboard-model'
import type { CardAnalytics } from './dashboard-source'
import { conjunction } from './filter-model'
import { schemaQuery, useLabels, useSubject } from './runtime'

export default function CardAnalyticsWidget({ dark, csrfToken, widget, object, id, onOpen }: {
  dark: boolean; csrfToken: string; widget: CardAnalytics; object: string; id: string
  onOpen?: (object: string, id: string) => void
}) {
  const { t, i18n, input, problem } = useLabels(dark)
  const source = useQuery(schemaQuery(useSubject(), widget.object, i18n.locale))
  if (source.isError) return <>
    <Alert dark={dark} tone="warning" title={problem(source.error)} />
    <ButtonControl appearance={input} label={t('retry')} onClick={() => void source.refetch()} />
  </>
  if (!source.data) return <ShellLoading>{t('loading')}</ShellLoading>
  // The target may have changed since publication. Never drop the card
  // predicate or substitute another relation when the original disappears.
  const link = cardLinks(source.data, object).find(item => item.key === widget.relationField)
  if (!id || (widget.currentRecord ? widget.object !== object || !!widget.relationField : !link)) {
    return <Alert dark={dark} tone="warning" title={i18n._('board.invalidSource')} />
  }
  const scope = link && { field: link.key, op: 'has', value: id }
  const filter = scope ? conjunction(widget.filter ? [widget.filter, scope] : [scope]) : widget.filter
  return <div className="flex max-h-96 min-h-0 flex-col overflow-auto p-2">
    <DashboardWidget widget={widget} recordId={widget.currentRecord ? id : undefined} schema={source.data} csrfToken={csrfToken} dark={dark}
      criteria={{ filter, search: widget.search }} open={record => onOpen?.(widget.object, record)} />
  </div>
}
