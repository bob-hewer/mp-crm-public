import { IconHelpSquare, type TablerIcon } from '@tabler/icons-react'
import loaders from '@tabler/icons-react/dynamic-imports'
import { lazy, Suspense, type LazyExoticComponent } from 'react'

export const catalogIconNames = Object.keys(loaders).sort()
const loaded = new Map<string, LazyExoticComponent<TablerIcon>>()

// Cache by name so recycling a virtual row never creates a new component type.
export function CatalogIcon({ name }: { name: string }) {
  if (!Object.hasOwn(loaders, name)) return <IconHelpSquare aria-hidden />
  let Glyph = loaded.get(name)
  if (!Glyph) {
    Glyph = lazy(async () => {
      try {
        return await loaders[name]()
      } catch {
        // A stale or offline lazy asset must not break the surrounding record.
        return { default: IconHelpSquare }
      }
    })
    loaded.set(name, Glyph)
  }
  return <Suspense fallback={<span aria-hidden className="size-full rounded-sm bg-current/10 motion-safe:animate-pulse" />}>
    <Glyph aria-hidden />
  </Suspense>
}
