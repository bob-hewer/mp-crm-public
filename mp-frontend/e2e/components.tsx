import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/styles.css'
import '../src/ui/overlay-scroll'

// Render the same stories in the standalone Vite fixture without the Storybook manager.
async function preview() {
  const params = new URLSearchParams(location.search)
  if (params.has('card')) {
    const { CardPreview } = await import('../src/ui/card/CardPreview')
    return <CardPreview />
  }
  if (params.has('shell')) {
    const { ShellPreview } = await import('../src/ui/shell/ShellPreview')
    return <ShellPreview />
  }
  if (params.has('rich-text')) {
    const { default: { component: RichText } } = await import('../src/ui/RichText.stories')
    return <RichText />
  }
  if (params.has('records')) {
    const { default: { component: Records } } = await import('../src/ui/records/Records.stories')
    return <Records />
  }
  const kind = params.get('calendar')
  if (kind === 'standard' || kind === 'resources' || kind === 'timeline' || kind === 'gantt' || kind === 'planning') {
    const { default: { component: CalendarPreview } } = await import('../src/ui/calendar/Calendar.stories')
    // Keep the 20 linked project tasks intact. Each extra task needs its own
    // assignee so both panes have real rows to scroll through.
    const assignments = kind === 'planning' && params.get('load') === '400'
      ? Array.from({ length: 380 }, (_, i) => ({ task: 'task-' + (i + 21), resource: 'resource-' + (i + 21), suffix: ' ' + (i + 21) }))
      : undefined
    return <CalendarPreview kind={kind} assignments={assignments} />
  }
  if (params.has('feedback')) {
    const { default: { component: Feedback } } = await import('../src/ui/feedback/Feedback.stories')
    return <Feedback mode="all" />
  }
  if (params.has('primitives')) {
    const { default: { component: Primitives } } = await import('../src/ui/Primitives.stories')
    return <Primitives locale="ru" />
  }
  if (params.has('typography')) {
    const { default: { component: Typography } } = await import('../src/ui/Typography.stories')
    return <Typography locale="en" />
  }
  if (params.has('tags')) {
    const { default: { component: Tags } } = await import('../src/ui/Tags.stories')
    return <Tags locale="en" />
  }
  if (params.has('order')) {
    const { default: { component: Order } } = await import('../src/ui/OrderPreview.stories')
    return <Order locale="en" />
  }
  const { default: { component: Fields } } = await import('../src/ui/Fields.stories')
  return <Fields locale="ru" admin={params.has('admin')} linear={params.has('linear')} attachmentsOnly={params.has('attachments')} />
}

const client = new QueryClient()
const story = await preview()
createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={client}>{story}</QueryClientProvider></StrictMode>,
)
