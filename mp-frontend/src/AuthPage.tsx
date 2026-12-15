import { useLingui } from '@lingui/react'
import { useRef, type CSSProperties, type ReactNode } from 'react'
import { AuthOrnament, defaultOrnament, type Ornament } from './AuthOrnament'
import type { useEntryPreferences } from './entry-preferences'
import { ControlPortalContext } from './ui/control-portal'
import { InterfaceSettings } from './ui/InterfaceSettings'
import { initialShell, shellVariables } from './ui/shell/shell-theme'

type PageProps = {
  appearance: ReturnType<typeof useEntryPreferences>
  width?: number
  ornament?: Ornament
  themeStyle?: CSSProperties
  children: ReactNode
}

export function AuthPage({ appearance, width, ornament = defaultOrnament, themeStyle, children }: PageProps) {
  const { i18n } = useLingui()
  const { locale, dark } = appearance
  const appName = i18n._('app.name')
  const [prefix] = appName.split(' ', 1)
  const portal = useRef<HTMLDivElement>(null)
  const defaults = shellVariables(initialShell, dark ? 'dark' : 'light')
  const style = width ? { '--spacing-auth': width + 'px' } as CSSProperties : undefined
  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={themeStyle ?? defaults.style}
        className={`relative isolate grid h-dvh min-h-min grid-cols-1 grid-rows-[1fr_auto_1fr] place-items-center bg-page px-3 py-4 font-sans text-content ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        <AuthOrnament variant={ornament} />
        <p className="pt-12 pb-6 text-5xl leading-none font-extrabold tracking-tighter whitespace-nowrap sm:text-6xl lg:text-7xl">
          <span className="text-[color:var(--shell-logo,var(--color-muted))]">{prefix}</span>{appName.slice(prefix.length)}
        </p>
        <section className={`max-w-full rounded-lg border-card border-outline bg-surface p-5 ${defaults.theme.elevation}`}>
          <div className="w-auth max-w-full" style={style}>{children}</div>
        </section>
        <header className="absolute end-3 top-3 sm:end-6 sm:top-6">
          <InterfaceSettings {...appearance} />
        </header>
        <div className="absolute inset-x-0 top-0" ref={portal} />
      </main>
    </ControlPortalContext.Provider>
  )
}
