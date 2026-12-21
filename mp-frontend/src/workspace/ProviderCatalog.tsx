import { IconBucket, IconPlus, IconServer2, IconWorldUp } from '@tabler/icons-react'
import { ButtonControl } from '../ui/ActionControls'
import { Tag } from '../ui/Tag'
import { useBuilderLabels } from './BuilderFields'
import type { Adapter } from './Storage'

export function ProviderIcon({ type }: { type: Adapter }) {
  const size = 'size-8 shrink-0'
  switch (type) {
    case 'local': return <IconServer2 aria-hidden className={size + ' text-muted'} />
    case 's3': return <IconBucket aria-hidden className={size + ' text-amber-500'} />
    case 'webdav': return <IconWorldUp aria-hidden className={size + ' text-violet-400'} />
    case 'google_drive': return <svg aria-hidden className={size} viewBox="0 0 32 32">
      <path fill="#00832d" d="M11 4Q12 2 15 2h2q3 0 4 2l-5 8Z" />
      <path fill="#00ac47" d="M11 4 2 20h10l4-8Z" />
      <path fill="#ffba00" d="m21 4 9 16H20l-4-8Z" />
      <path fill="#0066da" d="M2 20q-1 2 0 4l2 4q1 2 3 2l5-10Z" />
      <path fill="#2684fc" d="M7 30h18l-5-10h-8Z" />
      <path fill="#ea4335" d="M30 20q1 2 0 4l-2 4q-1 2-3 2l-5-10Z" />
    </svg>
    case 'yandex_disk': return <svg aria-hidden className={size} viewBox="0 0 32 32">
      <path fill="#175bc3" d="M4 20C4 8 12 1 21 8L27 12Z" />
      <g transform="rotate(-25 16 17)">
        <ellipse fill="#2979ff" cx="16" cy="17" rx="17" ry="7" />
        <ellipse fill="white" cx="17" cy="20" rx="8" ry="2.5" />
      </g>
    </svg>
  }
}

const providers = ['google_drive', 'yandex_disk', 's3', 'webdav'] as const

export function ProviderCatalog({ dark, labels: s, connections, add, oauthReady }: {
  oauthReady: (type: Adapter) => boolean
  dark: boolean
  labels: (key: string) => string
  connections: { type: Adapter }[]
  add?: (type: Adapter) => void
}) {
  const { action } = useBuilderLabels(dark)
  return <section aria-label={s('catalog')} className="grid gap-3">
    <h2 className="font-semibold">{s('catalog')}</h2>
    <div className="grid grid-cols-1 gap-2.5 @min-[34rem]:grid-cols-2 @min-[49rem]:grid-cols-3">
      {providers.map(type => {
        if (type === 'yandex_disk' && !oauthReady(type)) return null
        const count = connections.filter(item => item.type === type).length
        const label = s(count ? 'another' : 'connect')
        return <article key={type} className="relative flex gap-3 rounded-lg border-card border-record-divider bg-record-row p-4 text-record-ink">
          <ProviderIcon type={type} />
          <div className="flex min-w-0 flex-col items-start gap-1">
            <h3 className="flex items-center gap-2 font-semibold">{s(type)}
              {!!count && <Tag shape="badge" appearance={{ dark, border: action.border, variant: 'soft' }} label={String(count)} />}
            </h3>
            <p className="mb-auto text-sm">{s(type + (oauthReady(type) ? 'OAuthHint' : 'Hint'))}</p>
            {add && <ButtonControl className="static! -ms-2 whitespace-normal! after:absolute after:inset-0" label={label}
              aria-label={label + ' ' + s(type)} leading={<IconPlus />} appearance={{ ...action, tone: 'accent' }}
              onClick={() => add(type)} />}
          </div>
        </article>
      })}
    </div>
  </section>
}
