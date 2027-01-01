import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { FieldHelp } from '../ui/FieldActions'
import { RecordList } from '../ui/records/RecordList'
import { textClasses } from '../ui/typography'
import type { RelationRecord } from '../ui/RelationControl'
import { Choice, useBuilderLabels } from './BuilderFields'
import { RecordPicker } from './RecordPicker'
import { canReuse, changeDecision, type Decisions, type Package, type Review } from './builder-transfer'

export type Resolutions = { decisions: Decisions; replacements: Record<string, RelationRecord> }

export function BuilderMatches({ dark, csrfToken, disabled, report, pack, records, value, change }: {
  dark: boolean; csrfToken: string; disabled: boolean; report: Review; pack: Package; records: string[]
  value: Resolutions; change: (next: Resolutions) => void
}) {
  const { action, b, t } = useBuilderLabels(dark)
  const { decisions, replacements } = value
  const [shown, show] = useState(20)
  const [targets, reveal] = useState(20)
  const matches = Object.entries(report.matches)
  const external = Object.entries(report.external)
  const excluded = new Set(records)
  const clear = Object.keys(decisions).length > 0 || Object.keys(replacements).length > 0

  return <>
    {matches.length > 0 && <>
      <div className="flex items-center gap-1">
        <h3 className="font-semibold">{b('matches')} · {matches.length}</h3>
        <FieldHelp description={b('matchHint')} focusable />
      </div>
      {matches.slice(0, shown).map(([source, hits]) => {
        const ids = [...new Set(hits.map(hit => hit.id))]
        const choices = ids.filter(id => canReuse(hits, decisions, id))
        const create = !hits.some(hit => hit.unique)
        function target(id: string) {
          if (id === 'skip') return b('noDecision')
          if (id === 'create') return b('createRecord')
          return hits.some(hit => hit.id === id && hit.version > 0)
            ? b('liveMatch') + ' · ' + id : b('peerMatch') + ' · ' + pack.labels[id]
        }
        return <section key={source} className="grid min-w-0 gap-1">
          <Choice dark={dark} disabled={disabled} label={b('decision') + ' · ' + pack.labels[source]}
            items={['skip', ...create ? ['create'] : [], ...choices]} display={target} value={decisions[source] ?? 'skip'}
            change={id => change({ replacements, decisions: changeDecision(decisions, report.matches, source, id === 'skip' ? '' : id) })} />
          <RecordList readOnly label={b('matches') + ' · ' + pack.labels[source]} emptyLabel={t('empty')}
            data={hits.map((hit, index) => ({ ...hit, index }))} rowId={hit => String(hit.index)}>
            {({ fields, groupId, id, unique, version }) => <div className="min-w-0 whitespace-normal wrap-anywhere">
              {version > 0 ? <a className={textClasses('link')} target="_blank" rel="noopener noreferrer"
                href={'/crm/' + pack.owners[source] + '/record/' + id}>{b('liveMatch')} · {id} · {b('matchVersion')} {version}</a>
                : b('peerMatch') + ' · ' + pack.labels[id]}
              {' · ' + [fields.length ? fields.join(', ') : b('sameId'), unique && b('unique'),
                groupId && b('matchGroup') + ' ' + groupId, !choices.includes(id) && b('discardedPeer')].filter(Boolean).join(' · ')}
            </div>}
          </RecordList>
        </section>
      })}
      {matches.length > shown && <ButtonControl label={t('more')} appearance={action} onClick={() => show(shown + 20)} />}
    </>}
    {external.length > 0 && <>
      <div className="flex items-center gap-1">
        <h3 className="font-semibold">{b('external')} · {external.length}</h3>
        <FieldHelp description={b('externalHint')} focusable />
      </div>
      {external.slice(0, targets).map(([id, object]) => <RecordPicker key={object + id}
        dark={dark} csrfToken={csrfToken} object={object} excluded={excluded} showId disabled={disabled}
        label={[b('replacement'), object, id].join(' · ')} value={replacements[id] ?? null}
        change={target => {
          const next = { ...replacements }
          if (target) next[id] = target
          else delete next[id]
          change({ decisions, replacements: next })
        }} />)}
      {external.length > targets && <ButtonControl label={t('more')} appearance={action} onClick={() => reveal(targets + 20)} />}
    </>}
    {clear && <ButtonControl label={b('clearDecisions')} appearance={action} disabled={disabled}
      onClick={() => change({ decisions: {}, replacements: {} })} />}
  </>
}
