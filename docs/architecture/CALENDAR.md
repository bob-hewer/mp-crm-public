# Calendars

A calendar specification maps record fields to event start, optional end or duration, all-day state and display. [Calendar queries](../../app/server/src/mp_crm/presentation/calendar_queries.py) apply record authorization to a bounded time range. The [interval codec](../../app/server/src/mp_crm/presentation/calendar_values.py) accepts offset-bearing instants and converts inclusive stored all-day end dates to exclusive API bounds.

Rescheduling uses the [calendar command path](../../app/server/src/mp_crm/presentation/calendar_commands.py), including record version and allowed schedule-field updates. The global calendar combines configured feeds, projected events and user preferences. The [client calendar runtime](../../app/client/src/core/presentation/calendar) manages view state, source projections and queued changes.

The task calendar also uses [task planning](TASK_PLANNING.md) to enforce schedule dependencies. Resource capacity and reservations use [resource planning](RESOURCE_PLANNING.md).

The resource calendar integrates FullCalendar Premium through
`@fullcalendar/vue3-scheduler` under the AGPLv3 open-source license.
Resource TimeGrid and Resource Timeline plugins are registered.
Existing reservation commands and authorization remain authoritative.
