import { useState } from 'react'
import en from '../../../resources/i18n/en/workspace.json'
import ru from '../../../resources/i18n/ru/workspace.json'
import type { InterfaceLocale } from '../InterfaceSettings'
import { CardStages, stageStripClass, type StageVisit } from './CardStages'
import { useCardLabels } from './card-labels'
import type { StageAction } from './card-stages'

const stages = ['receivedStage', 'activeStage', 'reviewStage', 'completedStage', 'cancelledStage'] as const
const graph = { stages: [...stages], success: 'completedStage', failure: 'cancelledStage' }
const colors = ['#6495ed', '#a78bfa', '#f59e0b', '#34b899', '#e76d7b']
export type Stage = typeof stages[number]

export function StageSample({ dark, locale, value, branches, onChange }: {
  dark: boolean; locale: InterfaceLocale; value: Stage; branches?: boolean; onChange?: (value: Stage) => void
}) {
  const t = useCardLabels(locale)
  const messages = locale === 'ru' ? ru : en
  const [visits, update] = useState<StageVisit[]>(() => [
    { stage: value, enteredAt: new Date().toISOString(), durationSeconds: 0 },
  ])
  const kind = value === graph.success ? 'success' : value === graph.failure ? 'failure' :
    value === 'receivedStage' ? 'start' : 'normal'
  const transitions: (StageAction & { to: Stage })[] = kind === 'success' || kind === 'failure'
    ? [{ to: 'receivedStage', kind: 'reopen' }, { to: 'activeStage', kind: 'reopen' }]
    : [{ to: 'completedStage', kind: 'complete' }, { to: 'cancelledStage', kind: 'cancel' }]
  if (kind === 'start' || kind === 'normal') {
    if (value !== 'activeStage') transitions.push({ to: 'activeStage', kind: 'move' })
    if (value === 'activeStage' || branches && kind === 'start') transitions.push({ to: 'reviewStage', kind: 'move' })
  }
  return <section aria-label={t('stageBar')} className={stageStripClass}>
    <CardStages dark={dark} locale={locale} t={key => messages[`crm.${key}`]} stage={value} kind={kind}
      choices={stages.map((key, index) => ({ key, label: t(key), color: colors[index] }))} graph={graph}
      history={onChange && { key: value, visits }} transitions={transitions}
      select={onChange && (({ to }) => {
        const now = new Date()
        update(([active, ...earlier]) => [
          { stage: to, enteredAt: now.toISOString(), durationSeconds: 0 },
          { ...active, exitedAt: now.toISOString(), durationSeconds: Math.floor((now.getTime() - Date.parse(active.enteredAt)) / 1000) },
          ...earlier,
        ])
        onChange(to)
      })} />
  </section>
}
