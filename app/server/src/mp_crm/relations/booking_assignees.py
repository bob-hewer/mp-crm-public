"""Mirror the canonical Task assignee on every active booking in its transaction."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.relations.models import RelationEndpoint

if TYPE_CHECKING:
    from mp_crm.orm.relations.repository import RelationRepository
    from mp_crm.relations.writer import RelationPlan


async def booking_assignee_changes(
    plans: tuple[RelationPlan, ...], repository: RelationRepository
) -> tuple[RelationPlan, ...]:
    from mp_crm.relations.writer import RelationPlan  # noqa: PLC0415

    tasks = {
        repository.pair(p.endpoint, ref)[0]
        for p in plans
        if p.endpoint.relation.source.key == "Task"
        and p.endpoint.relation.spec.key == "assignee"
        for ref in (*p.removed, *p.added)
    }
    if not tasks:
        return ()
    graph = await repository.graph()
    if not any(
        r.source.key == "Booking" and r.spec.key == "responsible" for r in graph.all()
    ):
        return ()
    derived: list[RelationPlan] = []
    for task in sorted(tasks):
        assignee = await repository.current(
            RelationEndpoint(graph.get("Task", "assignee"), task)
        )
        bookings = await repository.active_current(
            RelationEndpoint(graph.get("Booking", "task"), task, reverse=True)
        )
        for booking in sorted(bookings):
            endpoint = RelationEndpoint(graph.get("Booking", "responsible"), booking)
            row = await repository.record(booking, lock=True)
            previous = await repository.current(endpoint)
            added = tuple(sorted(set(assignee) - set(previous)))
            removed = tuple(sorted(set(previous) - set(assignee)))
            if added or removed:
                await repository.change_many(endpoint, removed, add=False)
                await repository.change_many(endpoint, added, add=True)
                derived.append(RelationPlan(endpoint, row, removed, added))
    return tuple(derived)
