import { Button } from '@base-ui/react/button'
import { Input } from '@base-ui/react/input'
import { Select } from '@base-ui/react/select'
import { IconChevronDown, IconPlus } from '@tabler/icons-react'
import { controlSizeClasses, controlSizes, scaleVariables, type ControlScale } from './control-size'
import { ChoiceContent } from './ChoiceWidth'
import { itemClasses, popup } from './ChoiceControls'
import { controlFrame, defaultAppearance } from './control-appearance'
import { previewChoice } from './primitive-preview'
import { TonePicker } from './TonePicker'
import { CheckboxControl } from './ValueControls'
import { useRef, useState } from 'react'
import {
  buttonVariables, colorTransition, insetStroke, layers, paints, radii, stateClasses, states, variants,
  type ButtonStyles, type Recipe, type State, type Variant,
} from './button-preview'
import { buttonPalettes, widths } from './order-theme'
import type { useTypePreview } from './type-preview'
import { textMetrics, type TextSize } from './typography'

type Preview = ReturnType<typeof useTypePreview> & { scale: ControlScale }
type Mode = State | 'auto'
const select = 'min-w-0 w-full rounded-md border border-current/20 bg-transparent p-1.5 text-xs'

function Example({ variant, recipe, size, mode, preview }: {
  variant: Variant
  recipe: Recipe
  size: TextSize
  mode: Mode
  preview: Preview
}) {
  const [hover, setHover] = useState(false)
  const [pressed, setPressed] = useState(false)
  const state = mode === 'auto' ? (pressed ? 'pressed' : hover ? 'hover' : 'normal') : mode
  return (
    <Button type="button" aria-label={`${variant} ${size} · ${preview.t('buttonLabel')}`}
      className={`inline-flex cursor-pointer items-center justify-center whitespace-nowrap
        ${insetStroke} ${colorTransition} ${stateClasses[state]} ${recipe.radius} ${controlSizeClasses(size)} ${textMetrics('strong', preview.draft.strong)}
        ${variant === 'link' ? 'underline underline-offset-2' : ''}`}
      onPointerEnter={event => setHover(event.pointerType !== 'touch')}
      onPointerLeave={() => { setHover(false); setPressed(false) }}
      onPointerDown={event => setPressed(event.button === 0)}
      onPointerUp={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      onKeyDown={event => {
        if (event.key === ' ' || event.key === 'Enter') setPressed(true)
      }}
      onKeyUp={() => setPressed(false)}
      onBlur={() => setPressed(false)}>
      {variant === 'solid' && <IconPlus aria-hidden />}
      {preview.t('buttonLabel')}
    </Button>
  )
}

export function OrderButtons({ preview, dark, styles, edit }: {
  dark: boolean
  preview: Preview
  styles: ButtonStyles
  edit: (variant: Variant) => void
}) {
  const { t } = preview
  const [mode, setMode] = useState<Mode>('auto')
  const [large, setLarge] = useState(false)
  const visible = large ? controlSizes : controlSizes.slice(0, 5)
  const portal = useRef<HTMLDivElement>(null)
  const statuses = { new: t('newOrder'), ready: t('readyOrder'), closed: t('closedOrder') }
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-xl font-semibold">{t('controlsTitle')}</h3>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <CheckboxControl appearance={previewChoice(dark)} label={t('additionalSizes')} checked={large} onCheckedChange={setLarge} />
          <label className="flex items-center gap-2 whitespace-nowrap">
            {t('buttonState')}
            <select className={select} value={mode} onChange={event => setMode(event.target.value as Mode)}>
              {(['auto', ...states] as const).map(item => <option key={item} value={item}>{t(item)}</option>)}
            </select>
          </label>
        </div>
      </div>
      <div className="overflow-auto">
        <table className="w-full text-center">
          <thead className="text-xs text-muted">
            <tr>
              <th className="text-left">{t('buttonVariant')}</th>
              {visible.map(size => <th key={size} className="py-2">{size}</th>)}
            </tr>
          </thead>
          <tbody>
            {variants.map(variant => (
              <tr key={variant} style={buttonVariables(styles[variant])} className="border-t-rule border-t-divider">
                <th scope="row" className="sticky left-0 bg-surface pe-3 text-left">
                  <Button className="flex cursor-pointer items-center gap-2 py-2 text-sm font-medium hover:underline"
                    aria-label={`${t('editRow')} ${variant}`} onClick={() => edit(variant)}>
                    <span className="size-3 rounded-full border border-current/15 bg-accent" />
                    {variant}
                  </Button>
                </th>
                {visible.map(size => (
                  <td key={size} className="px-2 py-2">
                    <Example variant={variant} recipe={styles[variant]} size={size} preview={preview} mode={mode} />
                  </td>
                ))}
              </tr>
            ))}
            {(['inputLabel', 'selectLabel'] as const).map(kind => (
              <tr key={kind} className="border-t-rule border-t-divider">
                <th scope="row" className="sticky left-0 bg-surface pe-3 text-left text-sm font-medium">
                  {t(kind)}
                </th>
                {visible.map(size => {
                  const look = { ...defaultAppearance, size, fontSize: size, dark }
                  const frame = controlFrame(look, kind === 'inputLabel' ? 'input' : 'control')
                  const control = `${frame.className} ${controlSizeClasses(size)} ${textMetrics('body', preview.draft.body)}`
                  const label = `${t(kind)} ${size}`
                  return (
                    <td key={size} className="px-2 py-2">
                      {kind === 'inputLabel' ? (
                        <Input aria-label={label} defaultValue="0482"
                          size={8} style={frame.style} className={control} />
                      ) : (
                        <Select.Root defaultValue="new" items={statuses}>
                          <Select.Trigger aria-label={label} style={frame.style}
                            className={`${control} cursor-pointer justify-between whitespace-nowrap`}>
                            <ChoiceContent auto items={Object.values(statuses)}>
                              <Select.Value />
                            </ChoiceContent>
                            <Select.Icon><IconChevronDown /></Select.Icon>
                          </Select.Trigger>
                          <Select.Portal container={portal}>
                            <Select.Positioner alignItemWithTrigger={false} sideOffset={4} className="z-10">
                              <Select.Popup className={popup}>
                                {Object.entries(statuses).map(([status, name]) => (
                                  <Select.Item key={status} value={status}
                                    className={itemClasses(look)}>
                                    <Select.ItemText>{name}</Select.ItemText>
                                  </Select.Item>
                                ))}
                              </Select.Popup>
                            </Select.Positioner>
                          </Select.Portal>
                        </Select.Root>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div ref={portal} />
    </>
  )
}

export function ButtonEditor({ preview, variant, choose, recipe, change }: {
  preview: Preview
  variant: Variant
  choose: (value: Variant) => void
  recipe: Recipe
  change: (value: Recipe) => void
}) {
  const { t } = preview
  const { tone } = recipe
  return (
    <div className="min-h-0 overflow-auto overscroll-contain p-3 text-xs">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <label>{t('buttonVariant')}
          <select className={select} value={variant} onChange={event => choose(event.target.value as Variant)}>
            {variants.map(item => <option key={item}>{item}</option>)}
          </select>
        </label>
        <label>{t('radius')}
          <select className={select} value={recipe.radius}
            onChange={event => change({ ...recipe, radius: event.target.value as Recipe['radius'] })}>
            {radii.map(item => <option key={item}>{item}</option>)}
          </select>
        </label>
        <label>{t('borderWidth')}
          <select className={select} value={recipe.width}
            onChange={event => change({ ...recipe, width: Number(event.target.value) })}>
            {widths.map(item => <option key={item}>{item}</option>)}
          </select>
        </label>
      </div>
      <TonePicker label={t('paint')} paletteLabel={t('palette')} tone={tone}
        palettes={buttonPalettes} onChange={next => change({ ...recipe, tone: next })} />
      {states.map(state => (
        <fieldset key={state} className="mt-3 grid grid-cols-3 gap-2 border-t border-current/15 pt-2">
          <legend className="pe-2 text-sm font-semibold">
            <span className="me-3">{t(state)}</span>
            <span style={{ ...scaleVariables(preview.scale, ['sm']), ...buttonVariables(recipe) }}>
              <Example variant={variant} recipe={recipe} size="sm" preview={preview} mode={state} />
            </span>
          </legend>
          {layers.map(layer => {
            const value = recipe.states[state][layer]
            const label = `${t(state)} · ${t(layer)}`
            function setPaint(next: typeof value) {
              change({ ...recipe, states: {
                ...recipe.states, [state]: { ...recipe.states[state], [layer]: next },
              } })
            }
            return (
              <div key={layer} className="min-w-0">
                <label>{t(layer)}
                  <select className={select} aria-label={label} value={value.color}
                    onChange={event => setPaint({ ...value, color: event.target.value as typeof value.color })}>
                    {paints.map(item => <option key={item} value={item}>{t(item)}</option>)}
                  </select>
                </label>
                <div className="mt-1 flex items-center gap-1">
                  <input type="range" min={0} max={100} value={value.alpha} className="min-w-0 flex-1"
                    aria-label={`${label} · ${t('opacity')}`}
                    onChange={event => setPaint({ ...value, alpha: event.target.valueAsNumber })} />
                  <span className="tabular-nums">{value.alpha}%</span>
                </div>
              </div>
            )
          })}
        </fieldset>
      ))}
    </div>
  )
}
