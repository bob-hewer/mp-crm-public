import { useId } from 'react'

const cube = 'M0 -24 21 -12V12L0 24 -21 12V-12ZM-21 -12 0 0 21 -12M0 0V24'

// Each motif tiles in local SVG coordinates. Thumbnails use the same paths as the page.
const tiles = {
  waves: {
    width: 480, height: 148,
    motif: (
      <>
        <path d="M0 48C72 48 92 10 160 10S246 82 320 82 410 48 480 48" />
        <path d="M0 57C72 57 94 22 161 22S250 89 321 89 410 57 480 57" />
        <path d="M0 66C72 66 96 34 162 34S254 96 322 96 410 66 480 66" />
        <path d="M0 75C72 75 98 46 163 46S258 103 323 103 410 75 480 75" />
        <path d="M0 84C72 84 100 58 164 58S262 110 324 110 410 84 480 84" />
        <path d="M0 93C72 93 102 70 165 70S266 117 325 117 410 93 480 93" />
        <path d="M0 102C72 102 104 82 166 82S270 124 326 124 410 102 480 102" />
      </>
    ),
  },
  dots: {
    width: 24, height: 24,
    motif: <circle cx="12" cy="12" r="1.5" fill="currentColor" />,
  },
  cubes: {
    width: 160, height: 128,
    motif: (
      <>
        <path transform="translate(40 32)" d={cube} />
        <path transform="translate(120 96)" d={cube} />
        <path d="M115 32h10m-5 -5v10M35 96h10m-5 -5v10" />
      </>
    ),
  },
  orbits: {
    width: 240, height: 208,
    motif: (
      <g transform="translate(120 104) rotate(-30)">
        <circle r="74" />
        <circle r="42" />
        <ellipse rx="118" ry="36" />
        <circle cx="74" r="5" className="fill-page" />
        <circle cy="-36" r="3" fill="currentColor" />
        <circle cx="-118" r="4" fill="currentColor" />
      </g>
    ),
  },
  fans: {
    width: 120, height: 60,
    motif: [[0, 30], [120, 30], [60, 60], [0, 90], [120, 90]].map(([x, y]) => (
      <g key={`${x}-${y}`} transform={`translate(${x} ${y})`}>
        <circle r="60" className="fill-page" />
        <circle r="48" />
        <circle r="36" />
        <circle r="24" />
      </g>
    )),
  },
  links: {
    width: 224, height: 192,
    motif: (
      <>
        <path d="M0 48h32q16 0 16 16v16q0 16 16 16h28m20-20V16q0-16 16-16M132 96h28q16 0 16 16v16q0 16 16 16h32M112 116v60q0 16 16 16" />
        <path d="M0 144h28m168-96h28M76 0v20m0 152v20" />
        <rect x="92" y="76" width="40" height="40" rx="13" />
        <circle cx="112" cy="96" r="4" fill="currentColor" />
        <circle cx="32" cy="144" r="4" /><circle cx="192" cy="48" r="4" />
        <path d="M70 24h12m-6-6v12m-6 138h12m-6-6v12M156 48h8m-4-4v8" />
      </>
    ),
  },
}

export type Ornament = keyof typeof tiles
export const ornaments = Object.keys(tiles) as Ornament[]
export const defaultOrnament: Ornament = 'dots'

export function AuthOrnament({ variant, preview = false }: { variant: Ornament; preview?: boolean }) {
  const tile = useId()
  const { width, height, motif } = tiles[variant]
  const ink = variant === 'dots' ? 'text-neutral-ink/15' : 'text-neutral-ink/8'
  const surface = preview
    ? 'bg-page text-neutral-ink/40'
    : `absolute inset-0 -z-10 ${ink} mask-[radial-gradient(ellipse_at_center,transparent_25%,black_85%)]`
  return (
    <svg aria-hidden className={`pointer-events-none size-full ${surface}`}>
      <pattern id={tile} width={width} height={height} patternUnits="userSpaceOnUse"
        patternTransform={preview ? 'scale(0.35)' : undefined}
        fill="none" stroke="currentColor" strokeWidth={preview ? 2 : 1}>
        {motif}
      </pattern>
      <rect width="100%" height="100%" fill={`url(#${tile})`} />
    </svg>
  )
}
