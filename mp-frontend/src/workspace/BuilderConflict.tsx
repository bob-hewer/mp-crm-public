import { useQuery } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useRef } from 'react'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { SaveFeedback } from '../ui/feedback/Feedback'
import { useBuilderLabels } from './BuilderFields'
import { translationSource } from './builder-publication'
import { manager, sourceFor, type Publication } from './builder-model'
import { mergeSettings, type SettingConflict } from './merge-settings'
import { quiet, useSubject } from './runtime'

type Props = {
  dark: boolean
  csrfToken: string
  translationsOnly?: boolean
  base: Publication
  proposal: Publication
  auto: boolean
  onReview: (active: boolean) => void
  retry: (body: Publication) => void
  reload: () => void
}

export function BuilderConflict({ dark, csrfToken, translationsOnly, base, proposal, auto, onReview, retry, reload }: Props) {
  const { problem } = useBuilderLabels(dark)
  const subject = useSubject()
  const objects = Object.keys(proposal.objects)
  const catalogs = Object.keys(proposal.catalogOptions ?? {})
  const latest = useQuery({
    ...quiet, staleTime: Infinity,
    queryKey: ['crm', 'builder', 'conflict', subject, proposal.revision, objects, catalogs, translationsOnly],
    queryFn: async ({ signal }): Promise<Publication> => {
      const data = manager.parse(await request(translationsOnly ? 'admin/metadata/localization' : 'admin/metadata', { method: 'GET' }, signal))
      if (data.revision === proposal.revision) throw new RecordRequestError(409)
      const definitions = await Promise.all(objects.map(async key => {
        const item = data.objects.find(entry => entry.key === key)
        if (!item?.open) throw new RecordRequestError(403)
        const source = translationsOnly ? translationSource(item) : item.instance === false ? item.overrideSource : await sourceFor(key, csrfToken, signal)
        if (!source) throw new RecordRequestError(403)
        return [key, source] as const
      }))
      const options = catalogs.map(id => {
        const catalog = data.optionCatalogs[id]
        if (!catalog || catalog.readOnly) throw new RecordRequestError(403)
        return [id, catalog.options] as const
      })
      return { revision: data.revision, objects: Object.fromEntries(definitions),
        ...options.length && { catalogOptions: Object.fromEntries(options) } }
    },
  })
  const merged = latest.data && mergeSettings(base, proposal, latest.data)
  const attempt = useEffectEvent(retry)
  const started = useRef(false)
  const independent = merged && !merged.conflicts.length && auto
  useEffect(() => {
    if (!independent || !merged || started.current) return
    started.current = true
    attempt(merged.value)
  }, [merged, independent])
  // Reading the remote revision and rebasing independent changes are
  // still part of the save. Cancel a pending departure only on review.
  const reviewing = !independent && !latest.isFetching
  useEffect(() => {
    if (!reviewing) return
    onReview(true)
    return () => onReview(false)
  }, [reviewing, onReview])
  if (!reviewing) return null
  return <BuilderReview dark={dark} error={latest.error ? problem(latest.error) : undefined}
    conflicts={merged?.conflicts} reload={reload} retry={() => merged ? retry(merged.value) : void latest.refetch()} />
}

export function BuilderReview({ dark, error, conflicts, reload, retry }: {
  dark: boolean; error?: string; conflicts?: SettingConflict[]; reload: () => void; retry: () => void
}) {
  const { action, t, b } = useBuilderLabels(dark)
  const format = (value: unknown) => value === undefined ? '—' : JSON.stringify(value)
  return <SaveFeedback dark={dark} tone="error" title={error ?? b('reviewConflict')}
    description={conflicts?.map(({ path, local, remote }) => <div key={JSON.stringify(path)}>
      <strong>{path.join(' · ')}</strong>
      <p>{b('serverValue')} · {format(remote)}</p>
      <p>{b('draftValue')} · {format(local)}</p>
    </div>)}>
    <ButtonControl appearance={action} label={t('retry')} onClick={retry} />
    <ButtonControl appearance={action} label={t('reload')} onClick={reload} />
  </SaveFeedback>
}
