import { z } from 'zod'
import type { Section } from '../ui/shell/shell-labels'
import { objectKey } from './schema'
import { taskScopes } from './task-model'
import { nestedSettings, settingId, workflowTab } from './settings-navigation'
import { workflowKey } from './workflow-model'

export type Area = Section | 'settings' | 'trash'
export const destination = z.strictObject({
  object: z.string().max(128), section: z.string().max(132).optional(), key: z.guid().optional(),
  tab: workflowTab.optional(), edit: workflowKey.optional(), pipelineObject: objectKey.optional(),
})
type Destination = z.infer<typeof destination>

// A remembered target is a hint, not a permission or an arbitrary return URL.
// Re-resolve the parts against the current catalog on every rail click.
export function sectionPath(area: Area, target: Destination, access: {
  objectArea: (object: string) => Area | undefined
  setting: (object: string) => boolean
  trash: (object: string) => boolean
  tasks: boolean
  taskSource: (object: string) => boolean
}) {
  const { object, section, key } = target
  if (area === 'trash') return !section ? '/trash' : access.trash(section) ? '/trash/' + section : undefined
  if (area === 'calendar') return '/calendar'
  if (area === 'crm' && object === 'dashboard') return '/dashboard'
  if (area === 'tasks' && object === 'tasks' && access.tasks) {
    if (!section) return '/tasks'
    if (/^tag-[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(section) || section.startsWith('filter-') && z.guid().safeParse(section.slice(7)).success ||
      taskScopes.includes(section) || z.guid().safeParse(section).success ||
      section.startsWith('crm-') && access.taskSource(section.slice(4))) return '/tasks/' + section
    return
  }
  if (area === 'settings' && access.setting(settingId(object, section))) {
    if (object === 'settings' && section && (objectKey.safeParse(section).success ||
      nestedSettings.includes(section))) return '/settings/' + section
    if (object === 'workflows' && section && workflowKey.safeParse(section).success) {
      return '/workflows/' + section + (target.pipelineObject ? '?pipelineObject=' + target.pipelineObject : '')
    }
    if (object === 'workflows' && target.tab) return '/workflows?tab=' + target.tab
    if (object === 'workflow-actions' && target.edit) return '/workflow-actions?edit=' + target.edit
    if (!objectKey.safeParse(object).success) return '/' + object
  }
  if (!objectKey.safeParse(object).success || access.objectArea(object) !== area) return
  if (section === 'record' && key) return '/' + object + '/record/' + key
  if (object === 'ResourceSection' && section === 'category' && key) return '/ResourceSection/category/' + key
  return '/' + object
}
