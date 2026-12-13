import { TonePicker } from './TonePicker'
import { colorRoles, palettes, shadows, widths, type Theme } from './order-theme'
import type { useTypePreview } from './type-preview'

type EditorProps = {
  t: ReturnType<typeof useTypePreview>['t']
  theme: Theme
  onChange: (theme: Theme) => void
}

const select = 'rounded-md border border-current/20 bg-transparent px-2 py-1.5 text-xs font-medium'

export function OrderThemeEditor({ t, theme, onChange }: EditorProps) {
  return (
    <div className="min-h-0 overflow-auto overscroll-contain px-3 pb-3 text-xs">
      <div className="divide-y divide-current/10">
        {colorRoles.map(role => (
          <TonePicker key={role} label={t(role)} paletteLabel={t('palette')} tone={theme[role]}
            palettes={palettes.some(name => name === theme[role].palette) ? palettes : [theme[role].palette, ...palettes]}
            onChange={tone => onChange({ ...theme, [role]: tone })} />
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3 border-t border-current/10 pt-3 sm:grid-cols-3">
        {(['borderWidth', 'dividerWidth'] as const).map(key => (
          <label key={key} className="grid gap-1">
            {t(key)}
            <select className={select} value={theme[key]}
              onChange={event => onChange({ ...theme, [key]: Number(event.target.value) })}>
              {widths.map(width => <option key={width} value={width}>{width || t('off')}</option>)}
            </select>
          </label>
        ))}
        <label className="grid gap-1">
          {t('elevation')}
          <select className={select} value={theme.elevation} onChange={event => {
            const elevation = shadows.find(value => value === event.target.value)
            if (elevation) onChange({ ...theme, elevation })
          }}>
            {shadows.map(value => <option key={value} value={value}>{value === 'shadow-none' ? t('off') : value}</option>)}
          </select>
        </label>
        <label className="col-span-full flex items-center gap-2">
          {t('alpha')}
          <input className="min-w-0 flex-1 accent-blue-600" type="range" min={0} max={100}
            value={theme.alpha} disabled={theme.elevation === 'shadow-none'}
            onChange={event => onChange({ ...theme, alpha: event.target.valueAsNumber })} />
          <span className="w-9 text-right tabular-nums">{theme.alpha}%</span>
        </label>
      </div>
    </div>
  )
}
