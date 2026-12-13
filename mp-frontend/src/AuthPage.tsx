import { useLingui } from '@lingui/react'
import { useId, useRef, type CSSProperties, type ReactNode } from 'react'
import type { useEntryPreferences } from './entry-preferences'
import { ControlPortalContext } from './ui/control-portal'
import { InterfaceSettings } from './ui/InterfaceSettings'
import { initialThemes, themeVariables } from './ui/order-theme'
import { textClasses } from './ui/typography'

// A single, low-contrast line motif. Its ink follows the active scheme.
function Ornament() {
  const tile = useId()
  return (
    <svg aria-hidden className="pointer-events-none absolute inset-0 -z-10 size-full text-neutral-ink/8 mask-[radial-gradient(ellipse_at_center,transparent_25%,black_85%)]">
      <pattern id={tile} width="224" height="192" patternUnits="userSpaceOnUse" fill="none" stroke="currentColor">
        <path d="M0 48h32q16 0 16 16v16q0 16 16 16h28m20-20V16q0-16 16-16M132 96h28q16 0 16 16v16q0 16 16 16h32M112 116v60q0 16 16 16" />
        <path d="M0 144h28m168-96h28M76 0v20m0 152v20" />
        <rect x="92" y="76" width="40" height="40" rx="13" />
        <circle cx="112" cy="96" r="4" fill="currentColor" />
        <circle cx="32" cy="144" r="4" /><circle cx="192" cy="48" r="4" />
        <path d="M70 24h12m-6-6v12m-6 138h12m-6-6v12M156 48h8m-4-4v8" />
      </pattern>
      <rect width="100%" height="100%" fill={`url(#${tile})`} />
    </svg>
  )
}

type PageProps = {
  appearance: ReturnType<typeof useEntryPreferences>
  width?: number
  children: ReactNode
  tools?: ReactNode
}

export function AuthPage({ appearance, width, children, tools }: PageProps) {
  const { i18n } = useLingui()
  const { locale, dark } = appearance
  const portal = useRef<HTMLDivElement>(null)
  const theme = initialThemes[dark ? 'dark' : 'light']
  const style = width ? { '--spacing-auth': width + 'px' } as CSSProperties : undefined
  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={themeVariables(theme, dark)}
        className={`relative isolate grid min-h-dvh grid-cols-1 place-items-center bg-page px-3 py-20 font-sans text-content ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        <Ornament />
        <header className="absolute end-3 top-3 sm:end-6 sm:top-6">
          <InterfaceSettings {...appearance} />
        </header>
        <div className="flex w-full min-w-0 flex-col items-center gap-5">
          <p className={textClasses('h2')}>{i18n._('app.name')}</p>
          <section className={`max-w-full rounded-lg border-card border-outline bg-surface p-5 ${theme.elevation}`}>
            <div className="w-auth max-w-full" style={style}>{children}</div>
          </section>
        </div>
        {tools}
        <div className="absolute inset-x-0 top-0" ref={portal} />
      </main>
    </ControlPortalContext.Provider>
  )
}
