# Analytics

[Analytics endpoints](../../app/server/src/mp_crm/api/analytics_routes.py) expose aggregates, record activity, pipeline metrics and task planning metrics. Requests specify typed measures and scope. The service validates allowed fields and filters and applies their authorization to the query. A regrouping or scalar projection inherits the same data boundaries as its source records.

The [dashboard validator](../../app/server/src/mp_crm/presentation/analytics.py) checks widget geometry, chart configuration, paths, measures and global filters. [Client analytics](../../app/client/src/core/analytics) renders dashboard and metric widgets and manages widget settings. Widget configuration is a presentation resource or scoped preference, separate from the measure query.

Use the existing aggregation and scope APIs for new widgets so counts, related paths and filters behave consistently across consumers.
