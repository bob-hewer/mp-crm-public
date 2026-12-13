import { useRef, useState, type ReactNode } from 'react'
import { InterfaceSettings, type InterfaceLocale } from './InterfaceSettings'
import { ControlPortalContext } from './control-portal'
import { initialThemes, themeVariables } from './order-theme'
import { textClasses } from './typography'

type View = { locale: InterfaceLocale; dark: boolean }

export function Showcase({ title, children }: {
  title: (locale: InterfaceLocale) => string
  children: (view: View) => ReactNode
}) {
  const [locale, setLocale] = useState<InterfaceLocale>('ru')
  const [dark, setDark] = useState(false)
  const portal = useRef<HTMLDivElement>(null)
  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={themeVariables(initialThemes[dark ? 'dark' : 'light'], dark)}
        className={`min-h-dvh bg-page px-3 py-5 font-sans text-content sm:p-6 ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        {/* Always-mounted portals such as Toast resolve this ref on their first layout effect. */}
        <div ref={portal} />
        <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h1 className={textClasses('h3')}>{title(locale)}</h1>
          <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />
        </header>
        {children({ locale, dark })}
      </main>
    </ControlPortalContext.Provider>
  )
}
