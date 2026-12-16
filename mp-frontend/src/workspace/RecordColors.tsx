import { IconArrowDown, IconArrowUp, IconTrash } from '@tabler/icons-react'
import { useMemo, useState, type ReactNode } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CardSection } from '../ui/card/CardSection'
import { defaultAppearance } from '../ui/control-appearance'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { buttonPalettes, type Tone } from '../ui/order-theme'
import { Tag } from '../ui/Tag'
import { ToneRow } from '../ui/TonePicker'
import { Choice, Toggle } from './BuilderFields'
import { boardLanes, type Lane } from './board-model'
import { paint } from './pipeline'
import { colorPlan, enumColors, type ColorSettings, type ColorView } from './record-colors'
import type { ViewSettings } from './record-view-settings'
import type { Screen } from './runtime'
import { useLabels } from './runtime'
import { label } from './schema'

type Props = Screen & {
  views: ColorView[]
  settings: ViewSettings
  groupBy?: string
  fixedPipeline?: boolean
  close: () => void
  apply: (patch: ViewSettings) => void
}
const defaultTone: Tone = { palette: 'blue', shade: '500' }

export function StageBadge({ label, dark, accent }: {
  label: string; dark: boolean; accent?: { backgroundColor: string; color?: string }
}) {
  const { border } = defaultAppearance
  // Only explicit RGB values have known luminance. Palette variables depend
  // on the active theme, so keep neutral text next to their color sample.
  if (accent && (accent.color === '#000' || accent.color === '#fff')) {
    return <Tag label={label} shape="badge" accent={accent.backgroundColor}
      appearance={{ border, dark: accent.color === '#000', variant: 'solid', state: 'normal' }} />
  }
  return <Tag label={label} shape="badge" appearance={{ dark, border, variant: 'soft', tone: 'content' }}
    leading={accent && <span className="block size-full rounded-full inset-ring inset-ring-current/20" style={{ backgroundColor: accent.backgroundColor }} />} />
}

function Swatch({ dark, tone, name, change, inherited }: {
  dark: boolean; tone: Tone; name: string; change: (tone: Tone) => void; inherited?: ReactNode
}) {
  const { t } = useLabels(dark)
  return <ToneRow label={name} tone={tone} onChange={change} inherited={inherited}>
    <div className="min-w-40 flex-1">
      <Choice dark={dark} label={t('palette')} value={tone.palette} items={buttonPalettes}
        change={key => {
          const palette = buttonPalettes.find(name => name === key)
          if (palette) change({ ...tone, palette })
        }} />
    </div>
  </ToneRow>
}

export function LaneColor({ dark, lane, groupBy, settings, close, apply }: {
  dark: boolean; lane: Lane; groupBy: string; settings?: ViewSettings; close: () => void; apply: Props['apply']
}) {
  const { t, primary } = useLabels(dark)
  const colors = settings?.groupBy === groupBy ? settings.laneColors ?? [] : []
  const current = colors.find(item => item.key === lane.value)
  const [tone, change] = useState(current?.tone)
  const title = t('laneColors') + ' · ' + lane.label
  function save() {
    const laneColors = colors.filter(item => item.key !== lane.value)
    if (tone) laneColors.push({ key: lane.value, tone })
    apply({ groupBy, laneColors, ...(tone && { colorColumns: true }) })
    close()
  }
  return <Modal title={title} open onClose={close}>
    <FieldSet usage="admin">
      <div className="grid w-[min(28rem,90vw)] gap-3 p-3">
        <h2 className="font-semibold">{title}</h2>
        <Swatch name={lane.label} tone={tone ?? defaultTone} change={change} dark={dark}
          inherited={tone ? undefined : <StageBadge dark={dark} label={lane.label} accent={paint(lane.color)} />} />
        <footer className="flex flex-wrap justify-end gap-2">
          <ButtonControl label={t('useStageColor')} appearance={dialogSecondary(dark)} disabled={!tone} onClick={() => change(undefined)} />
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
          <ButtonControl label={t('apply')} appearance={primary} onClick={save} />
        </footer>
      </div>
    </FieldSet>
  </Modal>
}

export function RecordColors({ dark, schema, views, settings, groupBy, fixedPipeline = false, close, apply }: Props) {
  const { t, i18n, action, primary } = useLabels(dark)
  const b = (id: string) => i18n._('board.' + id)
  const button = { ...action, size: 'md' } as const
  const initial = groupBy ? settings.boardColors : settings.tableColors
  const [mode, setMode] = useState<ColorSettings['mode']>(initial?.mode ?? 'none')
  const enums = enumColors(schema)
  const [field, selectField] = useState(initial?.mode === 'field' ? initial.field : enums[0])
  const [rules, setRules] = useState(initial?.mode === 'rules' ? initial.rules : [])
  const [columns, setColumns] = useState(settings.colorColumns ?? schema.views?.kanbanColorColumns ?? true)
  const groups = groupBy ? boardLanes(schema, groupBy, settings, fixedPipeline, b) : []
  const [laneColors, update] = useState(groupBy === settings.groupBy ? settings.laneColors ?? [] : [])
  const [index, selectLane] = useState(0)
  const item = groups[index]
  const selected = laneColors.find(value => value.key === item?.value)
  const available = useMemo(() => views.filter(view => view.filter && !colorPlan(schema, [view],
    { mode: 'rules', rules: [{ view: view.id, tone: defaultTone }] }).invalid), [schema, views])
  const choices = available.map(view => view.id)
  const first = choices.find(id => !rules.some(rule => rule.view === id))
  const missing = mode === 'field' ? !enums.includes(field) :
    mode === 'rules' && (!rules.length || rules.some(rule => !choices.includes(rule.view)))
  const title = t(groupBy ? 'boardColors' : 'tableColors')
  function move(index: number, step: number) {
    const next = [...rules]
    next.splice(index + step, 0, ...next.splice(index, 1))
    setRules(next)
  }
  function save() {
    const colors: ColorSettings = mode === 'field' ? { mode, field } : mode === 'rules' ? { mode, rules } : { mode }
    apply(groupBy ? { boardColors: colors, groupBy, colorColumns: columns, laneColors } : { tableColors: colors })
    close()
  }
  return <Modal open onClose={close} title={title}>
    <FieldSet usage="admin">
      <div className="flex max-h-[90dvh] w-[min(34rem,94vw)] max-w-full flex-col gap-3 p-3">
        <h2 className="font-semibold">{title}</h2>
        <div className="grid min-h-0 grid-cols-1 gap-3 overflow-auto p-1">
          {groupBy && <>
            <Toggle dark={dark} label={t('colorColumns')} checked={columns} change={setColumns} />
            {columns && item && <CardSection dark={dark} title={t('laneColors')}>
              <Choice dark={dark} label={t('lane')} value={String(index)} items={groups.map((_, i) => String(i))}
                display={key => groups[Number(key)].label} change={key => selectLane(Number(key))} />
              <Swatch dark={dark} name={item.label} tone={selected?.tone ?? defaultTone}
                inherited={selected ? undefined : <StageBadge dark={dark} label={item.label} accent={paint(item.color)} />}
                change={tone => update([...laneColors.filter(value => value.key !== item.value), { key: item.value, tone }])} />
              <ButtonControl label={t('useStageColor')} appearance={dialogSecondary(dark)} disabled={!selected}
                onClick={() => update(laneColors.filter(value => value !== selected))} />
            </CardSection>}
          </>}
          <Choice dark={dark} label={t(groupBy ? 'cardColor' : 'rowColor')} items={['none', 'field', 'rules']}
            value={mode} display={key => t('color.' + key)}
            change={key => setMode(key === 'field' || key === 'rules' ? key : 'none')} />
          {mode === 'field' && (enums.length
            ? <Choice dark={dark} label={t('field')} value={enums.includes(field) ? field : ''} items={enums}
                display={key => label(key, schema.fields[key])} change={selectField} />
            : <p>{t('noColorFields')}</p>)}
          {mode === 'rules' && <>
            <p className="text-sm text-muted">{t('colorRuleHint')}</p>
            {rules.map((rule, i) => {
              const eligible = choices.filter(id => id === rule.view || !rules.some(other => other.view === id))
              const name = available.find(item => item.id === rule.view)?.name ?? t('missingView')
              const replace = (next: typeof rule) => setRules(rules.map((item, index) => i === index ? next : item))
              return <div key={i} className="grid min-w-0 grid-cols-1 gap-1 rounded-lg border border-divider p-2">
                <div className="flex items-center gap-1">
                  <span className="me-auto min-w-0 truncate font-semibold">{i + 1} · {name}</span>
                  <ButtonControl label={t('up') + ' · ' + name} appearance={button} iconOnly leading={<IconArrowUp />}
                    disabled={i === 0} onClick={() => move(i, -1)} />
                  <ButtonControl label={t('down') + ' · ' + name} appearance={button} iconOnly leading={<IconArrowDown />}
                    disabled={i === rules.length - 1} onClick={() => move(i, 1)} />
                  <ButtonControl label={t('remove') + ' · ' + name} appearance={button} iconOnly leading={<IconTrash />}
                    onClick={() => setRules(rules.filter((_, n) => n !== i))} />
                </div>
                <Choice dark={dark} label={t('savedFilter')} items={eligible} value={eligible.includes(rule.view) ? rule.view : ''}
                  display={id => available.find(item => item.id === id)?.name ?? t('missingView')} change={view => replace({ ...rule, view })} />
                <Swatch dark={dark} name={name} tone={rule.tone} change={tone => replace({ ...rule, tone })} />
              </div>
            })}
            <ButtonControl label={t('addRule')} appearance={dialogSecondary(dark)} disabled={!first || rules.length >= 16}
              onClick={() => { if (first) setRules([...rules, { view: first, tone: defaultTone }]) }} />
          </>}
        </div>
        <footer className="flex flex-wrap justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
          <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} disabled={missing} onClick={save} />
        </footer>
      </div>
    </FieldSet>
  </Modal>
}
