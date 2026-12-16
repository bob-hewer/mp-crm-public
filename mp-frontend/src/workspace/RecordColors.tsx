import { IconArrowDown, IconArrowUp, IconTrash } from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CardSection } from '../ui/card/CardSection'
import { ColorPicker } from '../ui/ColorIconField'
import { catalogColors, colorAccent } from '../ui/catalog-colors'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { buttonPalettes, type Tone } from '../ui/order-theme'
import { ToneRow } from '../ui/TonePicker'
import { Choice, Toggle } from './BuilderFields'
import { boardLanes, type Lane } from './board-model'
import { colorPlan, enumColors, type ColorSettings, type ColorView } from './record-colors'
import type { ViewSettings } from './record-view-settings'
import type { Screen } from './runtime'
import { useLabels } from './runtime'
import { label, options, type FieldInfo } from './schema'

type Props = Screen & {
  views: ColorView[]
  settings: ViewSettings
  groupBy?: string
  fixedPipeline?: boolean
  close: () => void
  apply: (patch: ViewSettings) => void
}
const defaultTone: Tone = { palette: 'blue', shade: '500' }

function Swatch({ dark, tone, name, change }: {
  dark: boolean; tone: Tone; name: string; change: (tone: Tone) => void
}) {
  const { t } = useLabels(dark)
  return <ToneRow label={name} tone={tone} onChange={change}>
    <div className="min-w-40 flex-1">
      <Choice dark={dark} label={t('palette')} value={tone.palette} items={buttonPalettes}
        change={key => {
          const palette = buttonPalettes.find(name => name === key)
          if (palette) change({ ...tone, palette })
        }} />
    </div>
  </ToneRow>
}

type LaneColors = NonNullable<ViewSettings['laneColors']>

export function columnPalette(field: FieldInfo): readonly string[] {
  const source = field.settings?.optionSource
  if (!source || typeof source !== 'object' || Array.isArray(source) || source.kind !== 'catalog') return catalogColors
  return [...new Set(options(field).flatMap(({ active, color }) => active && color && colorAccent(color) ? [color] : []))]
}

function selectedColor(colors: LaneColors, lane: Lane, palette: readonly string[]) {
  const saved = colors.find(entry => entry.key === lane.value)
  if (!saved) return
  const name = 'color' in saved ? saved.color : saved.tone.shade === '500' ? saved.tone.palette : undefined
  return name && palette.includes(name) ? name : undefined
}

function LanePicker({ dark, lane, value, palette, reset, change, marker }: {
  dark: boolean; lane: Lane; value?: string; palette: readonly string[]; reset: boolean
  change: (color?: string) => void; marker?: string
}) {
  const { t, i18n } = useLabels(dark)
  const label = i18n._('board.columnColor') + ' · ' + lane.label
  return <ColorPicker dark={dark} value={value} colors={palette} onChange={change}
    reset={reset ? { label: t('useStageColor'), onClick: () => change() } : undefined}
    trigger={<button type="button" aria-label={label}
      className="-mx-1.5 inline-grid size-6 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-current/10 focus-visible:outline-record-selection">
      <span data-lane-color="" aria-hidden className="size-2.5 rounded-full ring ring-control-border"
        style={{ backgroundColor: marker }} />
    </button>} />
}

// The header and the view editor share the same palette and reset semantics.
// Only the view override changes. The grouping field and its catalog are untouched.
export function laneAppearance(dark: boolean, lane: Lane, palette: readonly string[], groupBy: string,
  settings?: ViewSettings, apply?: Props['apply'], pipeline = false) {
  const colors = settings?.groupBy === groupBy ? settings.laneColors ?? [] : []
  const override = selectedColor(colors, lane, palette)
  const enabled = settings?.colorColumns !== false
  const value = enabled ? override ?? lane.color : pipeline ? lane.color : undefined
  const color = colorAccent(value) ?? (enabled || pipeline ? 'var(--color-slate-500)' : undefined)
  const reset = colors.some(entry => entry.key === lane.value)
  function change(next?: string) {
    if (next && !palette.includes(next)) return
    const laneColors = colors.filter(entry => entry.key !== lane.value)
    if (next && next !== lane.color) laneColors.push({ key: lane.value, color: next })
    apply?.({ groupBy, laneColors, ...(next && { colorColumns: true }) })
  }
  const colorPicker = apply && (palette.length || reset) ? <LanePicker dark={dark} lane={lane} marker={color}
    value={value} palette={palette} change={change} reset={reset} /> : undefined
  return { color, colorPicker }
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
  const picker = groupBy && item && columns && laneAppearance(dark, item, columnPalette(schema.fields[groupBy]), groupBy,
    { groupBy, laneColors }, patch => update(patch.laneColors ?? [])).colorPicker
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
            {picker && <CardSection dark={dark} title={t('laneColors')}>
              <div className="flex items-center gap-3 px-2">
                {picker}
                <div className="min-w-0 flex-1">
                  <Choice dark={dark} label={t('lane')} value={String(index)} items={groups.map((_, i) => String(i))}
                    display={key => groups[Number(key)].label} change={key => selectLane(Number(key))} />
                </div>
              </div>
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
