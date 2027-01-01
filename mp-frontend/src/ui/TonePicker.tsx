import { IconCheck } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import { Hint } from './Hint'
import { color, colorName, shades, type Tone } from './order-theme'

type RowProps = {
  label: string
  tone: Tone
  onChange: (tone: Tone) => void
}

type Props = RowProps & {
  paletteLabel: string
  palettes: readonly Tone['palette'][]
}

export function TonePicker({ label, paletteLabel, tone, palettes, onChange }: Props) {
  return (
    <ToneRow label={label} tone={tone} onChange={onChange}>
      <select aria-label={`${label} · ${paletteLabel}`} value={tone.palette} className="rounded-md border border-current/20 bg-transparent px-2 py-1.5 text-xs font-medium"
        onChange={event => {
          const palette = palettes.find(value => value === event.target.value)
          if (palette) onChange({ ...tone, palette })
        }}>
        {palettes.map(name => <option key={name}>{name}</option>)}
      </select>
    </ToneRow>
  )
}

export function ToneRow({ label, tone, onChange, children, inherited }: RowProps & { children: ReactNode; inherited?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-2 py-2.5">
      <div className="me-auto w-32 max-w-full wrap-anywhere text-sm">
        {inherited ?? <>
          <div className="font-medium">{label}</div>
          <div className="font-mono opacity-75">{colorName(tone)}</div>
        </>}
      </div>
      {children}
      <div role="group" aria-label={label} className="grid min-w-[min(100%,250px)] flex-1 auto-cols-fr grid-flow-col gap-0.5">
        {shades.map(shade => {
          const candidate = { ...tone, shade }
          const selected = inherited === undefined && shade === tone.shade
          const light = shade === 'white' || Number(shade) <= 400
          return (
            <Hint key={shade} content={colorName(candidate)} trigger={
              <button type="button" aria-pressed={selected}
                aria-label={`${label} · ${colorName(candidate)}`}
                style={{ backgroundColor: color(candidate) }}
                className="grid h-8 min-w-0 cursor-pointer place-items-center rounded-sm border border-black/10 hover:z-10 hover:ring-2 hover:ring-ring aria-pressed:z-10 aria-pressed:ring-2 aria-pressed:ring-content"
                onClick={() => onChange(candidate)}>
                {selected && <IconCheck size={14} stroke={3} className={light ? 'text-black' : 'text-white'} />}
              </button>
            } />
          )
        })}
      </div>
    </div>
  )
}
