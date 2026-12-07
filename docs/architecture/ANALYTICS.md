# Analytics

[Analytics endpoints](../../app/server/src/mp_crm/api/analytics_routes.py) expose aggregates, record activity, pipeline metrics and task planning metrics. Requests specify typed measures and scope. The service validates allowed fields and filters and applies their authorization to the query. A regrouping or scalar projection inherits the same data boundaries as its source records.

The [dashboard validator](../../app/server/src/mp_crm/presentation/analytics.py) checks widget geometry, chart configuration, paths, measures and global filters. [Client analytics](../../app/client/src/core/analytics) renders dashboard and metric widgets and manages widget settings. Widget configuration is a presentation resource or scoped preference, separate from the measure query.

Use the existing aggregation and scope APIs for new widgets so counts, related paths and filters behave consistently across consumers.

`AnalyticsChart` receives ordered items with their labels, numeric measures or
null, and formatted display values. It reports selection by the item's original
index. Analytics widgets and task metrics use that index with their existing
query and drill-down context.

The chart loads its TanStack Charts SVG renderer when a plot mounts. The renderer
owns the scales, marks, hit testing, and placement of plotted tooltips. Tooltip
labels and values wrap inside a fully visible plot when they fit. TanStack's
viewport portal keeps oversized tooltips and tooltips for partially visible
plots readable while the mark remains selectable. The CRM retains the localized
labels, legend, and keyboard controls for the source items, including groups
without a drawn mark. A null measure breaks a line and has no
bar or column. A zero measure uses a baseline tick in bar and column charts.
Doughnut segments use positive measures, while the analytics widget displays its
existing values list when the result contains negative measures.
