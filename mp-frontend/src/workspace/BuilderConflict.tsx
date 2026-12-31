import { useQuery } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { EditCancelled } from '../compare-edit'
import { resolveSettings } from './resolve-settings'
import { RecordRequestError, request } from '../records'
import { ModalActivity } from '../ui/Modal'
import { useEditConflict } from '../ui/EditConflict'
import { ButtonControl } from '../ui/ActionControls'
import { SaveFeedback } from '../ui/feedback/Feedback'
import { useBuilderLabels } from './BuilderFields'
import { manager, sourceFor, type Publication } from './builder-model'
import { mergeSettings, type SettingConflict } from './merge-settings'
import { quiet, useSubject } from './runtime'

type Props = {
  dark: boolean
  csrfToken: string
  base: Publication
  proposal: Publication
  onReview: (active: boolean) => void
  retry: (body: Publication, latest: Publication) => void
  reload: () => void
}

export function BuilderConflict({ dark, csrfToken, base, proposal, onReview, retry, reload }: Props) {
  const { problem } = useBuilderLabels(dark)
  const subject = useSubject()
  const objects = Object.keys(proposal.objects)
  const catalogs = Object.keys(proposal.catalogOptions ?? {})
  const latest = useQuery({
    ...quiet, staleTime: Infinity,
    queryKey: ['crm', 'builder', 'conflict', subject, proposal.revision, objects, catalogs],
    queryFn: async ({ signal }): Promise<Publication> => {
      const data = manager.parse(await request('admin/metadata', { method: 'GET' }, signal))
      if (data.revision === proposal.revision) throw new RecordRequestError(409)
      const definitions = await Promise.all(objects.map(async key => {
        const item = data.objects.find(entry => entry.key === key)
        if (!item?.open) throw new RecordRequestError(403)
        const source = item.instance === false ? item.overrideSource : await sourceFor(key, csrfToken, signal)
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
  const independent = merged && !merged.conflicts.length
  useEffect(() => {
    if (!independent || !merged || started.current) return
    started.current = true
    attempt(merged.value, latest.data!)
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
  if (!merged || !latest.data) return <BuilderRetry dark={dark} error={problem(latest.error)} reload={reload}
    retry={() => void latest.refetch()} />
  return <BuilderReview key={JSON.stringify(merged.conflicts)} dark={dark} conflicts={merged.conflicts}
    value={merged.value} reload={reload} retry={body => retry(body, latest.data!)} />
}

function BuilderRetry({ dark, error, reload, retry }: {
  dark: boolean; error?: string; reload: () => void; retry: () => void
}) {
  const { action, t, b } = useBuilderLabels(dark)
  return <SaveFeedback dark={dark} tone="error" title={error ?? b('reviewConflict')}>
    <ButtonControl appearance={action} label={t('retry')} onClick={retry} />
    <ButtonControl appearance={action} label={t('reload')} onClick={reload} />
  </SaveFeedback>
}

export function BuilderReview({ dark, conflicts, value, reload, retry }: {
  dark: boolean; conflicts: SettingConflict[]; value: Publication; reload: () => void; retry: (body: Publication) => void
}) {
  const { i18n } = useBuilderLabels(dark)
  const { choose, dialog } = useEditConflict(dark, i18n.locale)
  const [cancelled, cancel] = useState(false)
  const review = useEffectEvent(async (active: () => boolean) => {
    // Never apply a partial decision. The proposal already contains local
    // values and all unrelated remote edits, including ordered collections.
    try {
      const next = await resolveSettings(value, conflicts, ({ path, local, remote }) =>
        choose({ label: path.slice(1).join(' · '), local, remote }))
      if (active()) retry(next)
    } catch (error) {
      if (!(error instanceof EditCancelled)) throw error
      if (active()) cancel(true)
    }
  })
  useEffect(() => {
    if (cancelled) return
    let active = true
    void review(() => active)
    return () => { active = false }
  }, [cancelled])
  // A conflict is already part of the save. Registering its dialog as
  // another field editor would suspend that save and unmount the choice.
  return cancelled ? <BuilderRetry dark={dark} reload={reload} retry={() => cancel(false)} /> :
    <ModalActivity.Provider value={null}>{dialog}</ModalActivity.Provider>
}
