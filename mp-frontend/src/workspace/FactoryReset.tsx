import { ButtonControl } from '../ui/ActionControls'
import { useBuilderLabels } from './BuilderFields'
import { objectValue, withSetting, type FieldSummary, type Settings } from './builder-model'

export function factorySettings(item: FieldSummary | undefined, factory: boolean) {
  const values: Settings = {}
  if (factory) for (const { path, value } of item?.properties ?? []) {
    if (value !== undefined && /^\/settings\/[^/]+$/.test(path)) values[path.slice(10)] = value
  }
  return values
}

function valueAt(settings: Settings, path: string[]) {
  let value: Settings[string] = settings
  for (const name of path) value = objectValue(value)[name]
  return value
}

function remove(settings: Settings, [key, ...path]: string[]): Settings {
  const child = path.length ? remove(objectValue(settings[key]), path) : undefined
  return withSetting(settings, key, child && Object.keys(child).length ? child : undefined)
}

export function FactoryReset({ dark, item, overrides, settings, update }: {
  dark: boolean; item: FieldSummary; overrides?: Settings; settings: Settings; update: (next: Settings) => void
}) {
  const { b, action } = useBuilderLabels(dark)
  return <div className="flex flex-wrap gap-2 empty:hidden">
    {item.properties?.map(property => {
      if (!property.editable || !property.path.startsWith('/settings/') || !overrides) return null
      const path = property.path.slice(10).split('/')
      if (valueAt(overrides, path) === undefined || valueAt(settings, path) === undefined) return null
      return <ButtonControl key={property.path} appearance={action}
        label={b('resetFactory') + ' · ' + b(path.join('.'))} onClick={() => update(remove(settings, path))} />
    })}
  </div>
}
