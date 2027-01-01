import { useLingui } from '@lingui/react'
import { Link } from 'react-router'
import type { z } from 'zod'
import type { runSchema } from './Actions'
import { useWorkspaceCard } from './card-navigation'

export function WorkflowRecordLink({ run, close }: { run: z.infer<typeof runSchema>; close?: () => void }) {
  const record = useWorkspaceCard('other')
  const { i18n } = useLingui()
  return run.recordId && <Link {...record} onClick={close} className="crm-link wrap-anywhere"
    to={'/crm/' + run.object + '/record/' + run.recordId}>{run.recordLabel?.trim() || i18n._('workflows.historyRecord')}</Link>
}
