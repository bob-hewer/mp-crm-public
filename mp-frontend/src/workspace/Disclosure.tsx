import { IconChevronDown } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import { Button } from '../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'

export function Disclosure({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return <Collapsible className={className}>
    <CollapsibleTrigger render={<Button type="button" size="sm" variant="ghost" className="max-w-full" />}>
      <span className="truncate">{title}</span>
      <IconChevronDown data-icon="inline-end" aria-hidden className="motion-safe:transition-transform group-aria-expanded/button:rotate-180" />
    </CollapsibleTrigger>
    <CollapsibleContent keepMounted>{children}</CollapsibleContent>
  </Collapsible>
}
