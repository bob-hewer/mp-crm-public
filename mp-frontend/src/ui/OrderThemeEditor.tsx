import { IconCheck } from '@tabler/icons-react'
import { color, colorName, colorRoles, palettes, shades, shadows, widths, type Theme } from './order-theme'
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
        {colorRoles.map(role => {
          const tone = theme[role]
          return (
            <div key={role} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
              <div className="me-auto w-32">
                <div className="font-medium">{t(role)}</div>
                <div className="font-mono opacity-75">{colorName(tone)}</div>
              </div>
              <select aria-label={`${t(role)} · ${t('palette')}`} value={tone.palette} className={select}
                onChange={event => {
                  const palette = palettes.find(value => value === event.target.value)
                  if (palette) onChange({ ...theme, [role]: { ...tone, palette } })
                }}>
                {palettes.map(name => <option key={name}>{name}</option>)}
              </select>
              <div role="group" aria-label={t(role)} className="flex min-w-[250px] flex-1 gap-0.5">
                {shades.map(shade => {
                  const candidate = { ...tone, shade }
                  const selected = shade === tone.shade
                  const light = shade === 'white' || Number(shade) <= 400
                  return (
                    <button key={shade} type="button" aria-pressed={selected}
                      title={colorName(candidate)} aria-label={`${t(role)} · ${colorName(candidate)}`}
                      style={{ backgroundColor: color(candidate) }}
                      className="grid h-8 flex-1 cursor-pointer place-items-center rounded-sm border border-black/10 hover:z-10 hover:ring-2 hover:ring-blue-400 aria-pressed:z-10 aria-pressed:ring-2 aria-pressed:ring-blue-500"
                      onClick={() => onChange({ ...theme, [role]: candidate })}>
                      {selected && <IconCheck size={14} stroke={3} className={light ? 'text-black' : 'text-white'} />}
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })}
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
