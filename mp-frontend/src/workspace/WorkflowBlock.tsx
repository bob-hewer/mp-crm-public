import {
  IconArrowsSplit, IconApi, IconArrowFork, IconChecklist, IconCheckbox, IconClock, IconFilePlus, IconFileSearch, IconFilePencil,
  IconGitBranch, IconLink, IconLinkOff, IconListCheck, IconListSearch, IconPencilCheck, IconPlayerPlay,
  IconPlayerStop, IconRepeat, IconRestore, IconRoute, IconStack2, IconSwitchHorizontal, IconTrash,
} from '@tabler/icons-react'
import type { Block } from './workflow-model'

const icons = {
  trigger: IconPlayerPlay, create: IconFilePlus, read: IconFileSearch, update: IconFilePencil,
  createTask: IconListCheck, readTask: IconListSearch, updateTask: IconPencilCheck,
  link: IconLink, unlink: IconLinkOff, delete: IconTrash, restore: IconRestore, command: IconRoute,
  transition: IconSwitchHorizontal, 'compound-command': IconStack2, condition: IconArrowFork, call: IconGitBranch,
  parallel: IconArrowsSplit, wait: IconClock, foreach: IconRepeat, end: IconPlayerStop, http: IconApi, form: IconChecklist, approval: IconCheckbox,
}

export function WorkflowBlockIcon({ block }: { block: Block | 'trigger' }) {
  const Icon = icons[block]
  return <Icon aria-hidden className="size-5 shrink-0 text-accent" />
}
