import { Button } from '@base-ui/react/button'
import { TonePicker } from './TonePicker'
import { useState } from 'react'
import {
  buttonSizes, layers, paintColor, paints, radii, states, variants,
  type ButtonStyles, type Recipe, type State, type Variant,
} from './button-preview'
import { buttonPalettes, color, widths } from './order-theme'
import type { useTypePreview } from './type-preview'
import { textMetrics, textSize, type TextSize } from './typography'

type Preview = ReturnType<typeof useTypePreview>
type Mode = State | 'auto'
const sizes = Object.keys(buttonSizes) as TextSize[]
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
  const values = recipe.states[state]
  return (
    <Button type="button" aria-label={`${variant} ${size} · ${preview.t('buttonLabel')}`}
      className={`inline-flex cursor-pointer items-center justify-center whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2
        ${recipe.radius} ${buttonSizes[size]} ${textSize[size]} ${textMetrics('strong', preview.draft.strong)}
        ${variant === 'link' ? 'underline underline-offset-2' : ''}`}
      style={{
        borderWidth: recipe.width,
        backgroundColor: paintColor(recipe.tone, values.fill),
        color: paintColor(recipe.tone, values.ink),
        borderColor: paintColor(recipe.tone, values.stroke),
      }}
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
      {preview.t('buttonLabel')}
    </Button>
  )
}

export function OrderButtons({ preview, styles, edit }: {
  preview: Preview
  styles: ButtonStyles
  edit: (variant: Variant) => void
}) {
  const { t } = preview
  const [mode, setMode] = useState<Mode>('auto')
  const [large, setLarge] = useState(false)
  const visible = large ? sizes : sizes.slice(0, 5)
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-xl font-semibold">{t('buttons')}</h3>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={large} onChange={event => setLarge(event.target.checked)} />
            {t('additionalSizes')}
          </label>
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
          <thead className="text-xs text-(color:--order-muted)">
            <tr>
              <th className="text-left">{t('buttonVariant')}</th>
              {visible.map(size => <th key={size} className="py-2">{size}</th>)}
            </tr>
          </thead>
          <tbody>
            {variants.map(variant => (
              <tr key={variant} className="border-t-(length:--order-divider-width) border-t-(--order-divider)">
                <th scope="row" className="sticky left-0 bg-(--order-surface) pe-3 text-left">
                  <button className="flex cursor-pointer items-center gap-2 py-2 text-sm font-medium hover:underline"
                    aria-label={`${t('editRow')} ${variant}`} onClick={() => edit(variant)}>
                    <span className="size-3 rounded-full border border-current/15" style={{ backgroundColor: color(styles[variant].tone) }} />
                    {variant}
                  </button>
                </th>
                {visible.map(size => (
                  <td key={size} className="px-2 py-2">
                    <Example variant={variant} recipe={styles[variant]} size={size} preview={preview} mode={mode} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
            <Example variant={variant} recipe={recipe} size="sm" preview={preview} mode={state} />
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
