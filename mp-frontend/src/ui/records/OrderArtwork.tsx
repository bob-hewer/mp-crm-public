// Local cover art for the studio fixtures. No external images or network requests.
const colors = [
  'bg-indigo-950 fill-violet-500 text-fuchsia-200',
  'bg-teal-950 fill-teal-600 text-lime-200',
  'bg-orange-200 fill-orange-500 text-red-950',
  'bg-blue-950 fill-blue-500 text-sky-200',
  'bg-rose-100 fill-rose-500 text-rose-950',
  'bg-violet-950 fill-fuchsia-600 text-amber-100',
]

export function OrderArtwork({ id }: { id: string }) {
  const index = 2048 - Number(id)
  const theme = colors[index % colors.length]
  return (
    <svg aria-hidden viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" className={`size-full ${theme}`}>
      {index % 4 === 0 && <>
        <circle cx="100" cy="102" r="118" />
        <g transform="rotate(-20 180 90)">
          <circle cx="193" cy="96" r="85" className="fill-zinc-950" />
          {Array.from({ length: 10 }, (_, n) =>
            <circle key={n} cx="193" cy="96" r={36 + 4.5 * n} className="fill-none stroke-white/20" />)}
          <path d="M193 96 138 31Q163 10 204 12ZM193 96 248 161Q214 185 182 180Z" className="fill-white/10" />
          <circle cx="193" cy="96" r="30" className="fill-current" />
          <circle cx="193" cy="96" r="5" className="fill-zinc-950" />
        </g>
      </>}
      {index % 4 === 1 && <>
        <circle cx="224" cy="46" r="130" />
        {Array.from({ length: 45 }, (_, n) => {
          const height = 8 + Math.abs(Math.sin(n / 6) * Math.sin(n * 1.4) * 114)
          return <rect key={n} x={4 + n * 7} y={90 - height / 2} width="4" height={height} rx="2" className="fill-current" />
        })}
      </>}
      {index % 4 === 2 && <>
        <circle cx="145" cy="77" r="52" />
        <path d="M0 80 Q40 52 106 96 T225 92 T320 90 V180 H0Z" className="fill-current/60" />
        <path d="M0 98 Q60 72 151 121 T320 88 V180 H0Z" className="fill-current" />
        <path d="M0 154 Q64 167 144 135 T320 146 V180 H0Z" />
      </>}
      {index % 4 === 3 && <>
        <path d="M0 0 H320 V150 Q230 215 160 90 T0 30Z" />
        {Array.from({ length: 18 }, (_, n) =>
          <path key={n} d="M-20 142 C70 12 111 195 180 94 S254 3 340 66" transform={`translate(0 ${n * 5 - 45})`}
            className="fill-none stroke-current stroke-2" />)}
      </>}
    </svg>
  )
}
