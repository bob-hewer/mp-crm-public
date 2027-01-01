import type { InfiniteData, UseInfiniteQueryResult } from '@tanstack/react-query'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { usePlanningLabels } from './planning-labels'
import { useViewData } from './useViewData'
import { ViewError } from './ViewError'

export function CalendarAlert({ dark, error, title, retry, busy }: {
  dark: boolean; error?: unknown; title?: string; retry: () => void; busy?: boolean
}) {
  const { t, input, problem } = usePlanningLabels(dark)
  return <Alert dark={dark} tone="error" dismiss={false} title={title ?? problem(error)}
    description={<ButtonControl label={t('refresh')} appearance={input} disabled={busy} onClick={retry} />} />
}

export function useCalendarPages<T>(dark: boolean, result: UseInfiniteQueryResult<InfiniteData<T>>, refresh: string) {
  const pages = useViewData(result)?.pages
  const { error, isFetching } = result
  const retry = () => {
    if (pages && result.isFetchNextPageError) void result.fetchNextPage()
    else void result.refetch()
  }
  return {
    pages: pages ?? [],
    notice: error && pages && <CalendarAlert dark={dark} error={error} retry={retry} busy={isFetching} />,
    failure: error && !pages && <ViewError dark={dark} error={error} retry={retry} busy={isFetching} retryLabel={refresh} />,
  }
}
