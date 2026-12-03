"""Calendar selects matching scoped IDs first, then uses ordinary record projection."""

from dataclasses import replace
from uuid import UUID

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.presentation.access import PresentationAccess
from mp_crm.presentation.calendar_values import event_payload, parse_range
from mp_crm.presentation.i_view_queries import IViewQueries
from mp_crm.presentation.payload_reuse import PayloadReuse, payload_revision
from mp_crm.presentation.record_coloring import RecordColoring
from mp_crm.presentation.record_projection import PresentationRecords, display_fields
from mp_crm.presentation.requests import CalendarQuery
from mp_crm.records.errors import fail_value


class CalendarQueries:
    def __init__(
        self,
        uow: IUnitOfWork,
        access: PresentationAccess,
        queries: IViewQueries,
        records: PresentationRecords,
        coloring: RecordColoring,
    ) -> None:
        self._uow = uow
        self._access = access
        self._queries = queries
        self._records = records
        self._coloring = coloring

    async def events(
        self, actor_id: UUID, object_key: str, query: CalendarQuery
    ) -> dict[str, object]:
        start, end_exclusive, timezone, filters = (
            query.start,
            query.end_exclusive,
            query.timezone,
            query.filters,
        )
        interval = parse_range(start, end_exclusive, timezone)

        async def operation() -> dict[str, object]:
            decision, ui = await self._access.resolve(
                actor_id, object_key, "calendar", query.mapping
            )
            spec = ui.calendar
            if spec is None:
                fail_value("Calendar is disabled")
            decision.validate_query((), spec.start_field)
            selected = await self._queries.calendar_ids(
                decision.query_plan(filters, search=query.search),
                spec,
                interval,
            )
            rows = await self._records.read(
                decision,
                selected.ids,
                fields=display_fields(
                    decision,
                    (
                        spec.start_field,
                        spec.end_field,
                        spec.duration_field,
                        spec.all_day_field,
                        spec.color_field,
                        *query.fields,
                    ),
                    spec.coloring,
                ),
            )
            public_spec = replace(
                spec,
                color_field=spec.color_field
                if not spec.coloring
                and spec.color_field
                and decision.field_readable(spec.color_field)
                else None,
            )
            colors, live = await self._coloring.decorate(decision, spec.coloring, rows)
            events: list[dict[str, object]] = []
            reuse = PayloadReuse(decision, query.known_records)
            for row in rows:
                value = event_payload(
                    row, public_spec, decision.definition, interval.timezone
                )
                if value is not None:
                    if row.id in colors:
                        value["color"] = colors[row.id]
                    if row.id in live:
                        value["presentationRules"] = live[row.id]
                    events.append(reuse.project(value))
            return {
                "events": events,
                "timeZone": interval.timezone,
                "defaultView": spec.default_view,
                "policyRevision": decision.policy.revision,
                "modelRevision": decision.model_revision,
                "payloadRevision": payload_revision(decision),
            }

        return await self._uow.execute(operation, read=True)
