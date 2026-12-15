import type { AttachmentItem } from '../../records'
import type { CardLabels } from './card-labels'

type Folder = { field: string; label: string } & (
  | { kind: Exclude<AttachmentItem['kind'], 'relation' | 'record' | 'file'>; files: readonly File[] }
  | { kind: 'relation'; records: string[] }
)

export type FileRecord = {
  id: string
  title: string
  folders: Folder[]
}

export type FileEntry = { id: string; name: string } & (
  | { kind: 'file'; file: File }
  | { kind: Folder['kind'] | 'record'; children: FileEntry[] }
)

// The story has all file objects in memory. A live card reads the root
// total and expands one page of the requested branch at a time.
export function fileTree(records: FileRecord[], root: string, maxDepth = 4) {
  const byId = new Map(records.map(record => [record.id, record]))
  const originals = new Set<File>()
  function folders(id: string, path: string, ancestors: string[]): FileEntry[] {
    const record = byId.get(id)
    if (!record) return []
    const result: FileEntry[] = []
    for (const folder of record.folders) {
      const key = path + '/' + folder.field
      const children: FileEntry[] = []
      if (folder.kind === 'relation') {
        if (ancestors.length >= maxDepth) continue
        for (const target of folder.records) {
          const linked = byId.get(target)
          if (!linked || target === id || ancestors.includes(target)) continue
          children.push({ kind: 'record', id: key + '/' + target, name: linked.title,
            children: folders(target, key + '/' + target, [...ancestors, id]) })
        }
      } else {
        folder.files.forEach((file, index) => {
          originals.add(file)
          children.push({ kind: 'file', id: key + '/' + index, name: file.name, file })
        })
      }
      result.push({ kind: folder.kind, id: key, name: folder.label || folder.field, children })
    }
    return result
  }
  const entries = folders(root, root, [])
  return { entries, count: originals.size }
}

export function previewDocument(name: string, text: string) {
  return new File([text], name, { type: 'text/plain' })
}

export type FileExample = {
  id: string
  title: string
  files: File[]
  commentFiles?: File[]
  task: boolean
  tasks: string[]
}

export function previewFileRecords(t: CardLabels, examples: FileExample[]): FileRecord[] {
  const orderTasks = examples.filter(item => item.task).map(item => item.id)
  const customers = examples.filter(item => !item.task).map(item => item.id)
  const records = examples.map(({ id, title, task, files, commentFiles, tasks }): FileRecord => ({
    id, title, folders: [
      ...(!task ? [{ field: 'picture', kind: 'image' as const, label: t('mainImage'), files: [] }] : []),
      { kind: 'attachments', field: 'materials', label: t('materials'), files },
      ...(commentFiles ? [{ field: '$comment', kind: 'comments' as const, label: t('comments'), files: commentFiles }] : []),
      task
        ? { kind: 'relation', field: 'customer', label: t('clientFolder'), records: customers }
        : { kind: 'relation', field: 'orders', label: t('orders'), records: ['order'] },
      { kind: 'relation', field: 'tasks', label: t('tasks'), records: tasks },
    ],
  }))
  records.push({
    id: 'order', title: t('signOrder'), folders: [
      { kind: 'attachments', field: 'brief', label: t('brief'),
        files: [previewDocument(t('briefFile'), t('taskText'))] },
      { kind: 'relation', field: 'tasks', label: t('tasks'), records: orderTasks },
    ],
  })
  return records
}
