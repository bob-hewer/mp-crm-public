import { CardSection } from '../../ui/card/CardSection'
import { CrmField } from '../../ui/CrmField'
import { MultiChoiceControl } from '../../ui/MultiChoiceControl'
import { Conditions } from '../BuilderConditions'
import { recordSchema } from './ViewFilter'
import { dark, rules, t, type Board, type Lane, type Rules } from './model'

export const processes = { notify: t('Уведомить ответственного'), review: t('Создать задачу на проверку') }

export function requiredFields(board: Board): Record<string, string> {
  return {
    title: t('Название'), owner: board.kind === 'tasks' ? t('Исполнитель') : t('Ответственный'),
    project: t('Проект'), reason: t('Причина возврата'),
    ...board.kind !== 'tasks' && { client: t('Клиент'), amount: t('Сумма') },
  }
}

function Multiple({ label, names, value = [], change }: {
  label: string; names: Record<string, string>; value?: string[]; change: (keys: string[]) => void
}) {
  return <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum" label={label}>
    {control => <MultiChoiceControl {...control} width="full" items={Object.keys(names)} itemLabels={names}
      value={value} emptyLabel={t('Нет вариантов')} removeLabel={t('Убрать')} onValueChange={change} />}
  </CrmField>
}

export function RuleFields({ board, lane, update }: { board: Board; lane: Lane; update: (lane: Lane) => void }) {
  return (['entry', 'exit'] as const).map(key => {
    const { conditions, required, automation } = rules[key]
    if (!conditions && !required && !automation) return null
    const current = lane[key] ?? {}
    const change = (patch: Rules) => update({ ...lane, [key]: { ...current, ...patch } })
    return <CardSection dark={dark} key={key} expanded title={key === 'entry' ? t('При входе') : t('При выходе')}>
      <div className="grid gap-2 px-1 pb-1">
        {conditions && <Conditions dark={dark} label={t('Условия')} csrfToken="" schema={recordSchema(board)}
          value={current.conditions} change={conditions => change({ conditions })} />}
        {required && <Multiple label={t('Обязательные поля')} names={requiredFields(board)}
          value={current.required} change={required => change({ required })} />}
        {automation && <div className="grid gap-2 @lg:grid-cols-2">
          <Multiple label={t('Автоматизации до сохранения')} names={processes}
            value={current.before} change={before => change({ before })} />
          <Multiple label={t('Автоматизации после сохранения')} names={processes}
            value={current.after} change={after => change({ after })} />
        </div>}
      </div>
    </CardSection>
  })
}
