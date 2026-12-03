import { z } from 'zod';
import { translateUi } from '@core/i18n/ui-text';
import { widgetTabSchema, viewFilter, overlaps } from '@core/layouts/widget-contracts';
export const dashboardSchema = z
  .object({
    tabs: z.array(widgetTabSchema).min(1).max(50),
    startTab: z.string(),
    filters: z.record(z.string(), z.array(viewFilter).max(20)),
  })
  .strict()
  .superRefine((value, context) => {
    const ids = new Set<string>();
    const identity = (id: string) => {
      if (ids.has(id))
        context.addIssue({ code: 'custom', message: 'Duplicate dashboard identity' });
      ids.add(id);
    };
    for (const tab of value.tabs) {
      identity(tab.id);
      for (const [index, widget] of tab.widgets.entries()) {
        identity(widget.id);
        if (widget.kind !== 'analytics')
          context.addIssue({ code: 'custom', message: 'Unsupported dashboard widget' });
        if (tab.widgets.slice(0, index).some((other) => overlaps(widget, other)))
          context.addIssue({ code: 'custom', message: 'Overlapping dashboard widgets' });
      }
    }
    if (!value.tabs.some((tab) => tab.id === value.startTab))
      context.addIssue({ code: 'custom', message: 'Starting dashboard tab must exist' });
  });
export type DashboardDocument = z.infer<typeof dashboardSchema>;
export function initialDashboard(): DashboardDocument {
  return {
    tabs: [{ id: 'main', title: translateUi('main'), widgets: [] }],
    startTab: 'main',
    filters: {},
  };
}
