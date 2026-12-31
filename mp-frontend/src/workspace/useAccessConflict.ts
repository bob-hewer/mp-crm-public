import { useEditConflict } from '../ui/EditConflict'
import { useBuilderLabels } from './BuilderFields'
import { caption, type ObjectSummary } from './builder-model'
import type { SettingConflict } from './merge-settings'

export function useAccessConflict(dark: boolean, objects: ObjectSummary[], roles: Record<string, string>) {
  const { i18n } = useBuilderLabels(dark)
  const { choose, dialog } = useEditConflict(dark, i18n.locale)
  const text = (key: string) => i18n._('identity.matrix.' + key)
  function review({ path, local, remote }: SettingConflict) {
    const [area, object, id, property, key] = path
    if (area !== 'policies' || !id) return choose({ label: path.slice(1).join(' · '), local, remote })
    const [role, action] = id.split('/')
    const item = objects.find(entry => entry.key === object)
    const field = item?.fields?.find(entry => entry.key === key)
    const label = [item ? caption(item) : object, roles[role] ?? role, text(action), field ? caption(field) : key]
      .filter(Boolean).join(' · ')
    function display(value: unknown) {
      if (value === undefined) return text(property === 'fieldAccess' ? 'inherit' : 'none')
      if (value && typeof value === 'object' && 'scope' in value &&
        Object.keys(value).every(key => ['action', 'roleId', 'scope'].includes(key) ||
          key === 'fieldAccess' && !Object.keys((value as Record<string, object>)[key]).length)) return text(String(value.scope))
      return typeof value === 'string' ? text(value) : value
    }
    return choose({ label, local: display(local), remote: display(remote) })
  }
  return { review, dialog }
}
