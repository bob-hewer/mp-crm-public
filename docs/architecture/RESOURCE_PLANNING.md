# Resource Planning

Planning resources, sections, occupancies and bookings are factory record types. The [booking contract](../../app/server/src/mp_crm/records/resource_booking.py) defines time windows, requirements, allocations, version fences and the controlled mutation boundary. [Resource interval rules](../../app/server/src/mp_crm/records/resource_intervals.py) handle working windows, overlap and capacity calculations.

The [planning API](../../app/server/src/mp_crm/api/resource_calendar_routes.py) exposes resource discovery, calendar queries, availability, reservation CRUD and task-resource assignments. A reservation update coordinates resource capacity and context through [reservation commands](../../app/server/src/mp_crm/core/access/resource_reservations.py). Availability queries inform scheduling, and commands recheck constraints when writing.

The [resource planning page](../../app/client/src/platform/tasks/ResourcePlanningPage.vue) projects the selected ranges and backlog and delegates edits to shared planning adapters. Reservation writes must enter the specialized command boundary.
