import { IconHelpSquare, type Icon } from '@tabler/icons-react'
import loaders from '@tabler/icons-react/dynamic-imports'
import { lazy, Suspense } from 'react'

export const catalogIconNames = Object.keys(loaders).sort()
const loaded = new Map<string, Icon>()

// Cache by name so recycling a virtual row never creates a new component type.
export function catalogGlyph(name?: string): Icon | undefined {
  if (!name || !Object.hasOwn(loaders, name)) return
  let Glyph = loaded.get(name)
  if (!Glyph) {
    const Svg = lazy(async () => {
      try {
        return await loaders[name]()
      } catch {
        // A stale or offline lazy asset must not break the surrounding record.
        return { default: IconHelpSquare }
      }
    })
    Glyph = props => <Suspense fallback={<span aria-hidden className={props.className ?? 'size-full rounded-sm bg-current/10 motion-safe:animate-pulse'} />}>
      <Svg {...props} />
    </Suspense>
    loaded.set(name, Glyph)
  }
  return Glyph
}

export function CatalogIcon({ name }: { name: string }) {
  const Glyph = catalogGlyph(name) ?? IconHelpSquare
  return <Glyph aria-hidden />
}
