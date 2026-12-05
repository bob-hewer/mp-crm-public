"""Read occupancy and lock real record identities in the reservation transaction."""

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from uuid import UUID

from sqlalchemy import ColumnElement, func, or_, select

from mp_crm.orm.query_tables import QueryTables
from mp_crm.records.errors import FutureReservationsError
from mp_crm.records.models import RecordResult
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.resource_booking import TARGETS
from mp_crm.records.resource_intervals import Interval
from mp_crm.records.storage import identity_table, task_board_lists
from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from sqlalchemy import Table


@dataclass(frozen=True, slots=True)
class ResourceTarget:
    id: UUID
    key: str
    name: str
    section: UUID
    section_name: str
    kind: str
    capacity: int
    zone: str
    hours: tuple[str, ...]
    shown: bool
    reserve: bool
    manage: bool
    version: int
    contact: UUID | None

    @property
    def pool(self) -> UUID:
        return self.contact or self.id

    def payload(self) -> dict[str, object]:
        return {
            "id": str(self.id),
            "name": self.name,
            "objectKey": self.key,
            "sectionId": str(self.section),
            "kind": self.kind,
            "capacity": self.capacity,
            "timeZone": self.zone,
            "workingHours": list(self.hours),
            "showInCalendar": self.shown,
            "canReserve": self.reserve,
            "canManage": self.manage,
            "version": self.version,
        }


@dataclass(frozen=True, slots=True)
class ReservedInterval:
    id: UUID
    version: int
    target: UUID
    contact: UUID | None
    interval: Interval
    quantity: int
    booking: UUID | None
    task: UUID | None
    title: str
    creator: UUID | None

    @property
    def pool(self) -> UUID:
        return self.contact or self.target


class ResourceStore:
    def __init__(self, records: RecordRepository, registry: Registry) -> None:
        self.records, self.registry = records, registry

    async def graph(self) -> RelationGraph:
        return await self.registry.relations(self.records.session)

    def tables(self) -> QueryTables:
        return self.registry.query_tables(self.records.session)

    async def lock_ids(self, ids: set[UUID]) -> None:
        if ids:
            await self.records.session.execute(
                select(identity_table.c.id)
                .where(identity_table.c.id.in_(ids))
                .order_by(identity_table.c.id)
                .with_for_update()
            )

    async def targets(
        self, actor: UUID, *, admin: bool, ids: set[UUID] | None = None
    ) -> dict[UUID, ResourceTarget]:
        graph = await self.graph()
        tables = self.tables()
        result: dict[UUID, ResourceTarget] = {}
        for key in TARGETS:
            data, section = (
                tables.record(graph.definition(key)),
                tables.record(graph.definition("ResourceSection")),
            )
            section_edge = tables.relation(graph.get(key, "section"))
            section_id = identity_table.alias()
            joined = (
                data.join(identity_table, data.c.record_id == identity_table.c.id)
                .join(section_edge, section_edge.c.source_id == data.c.record_id)
                .join(section, section.c.record_id == section_edge.c.target_id)
                .join(section_id, section_id.c.id == section.c.record_id)
            )

            def permission(
                field: str, *, key: str = key, data: "Table" = data
            ) -> ColumnElement[bool]:
                edge = tables.relation(graph.get(key, field))
                return (
                    select(1)
                    .where(
                        edge.c.source_id == data.c.record_id, edge.c.target_id == actor
                    )
                    .correlate(data)
                    .exists()
                )

            columns = [
                data.c.record_id,
                data.c.name,
                section.c.record_id.label("section"),
                section.c.name.label("section_name"),
                section.c.kind,
                data.c.timeZone,
                data.c.workingHours,
                data.c.showInCalendar,
                identity_table.c.version,
                identity_table.c.created_by_user_id,
                or_(data.c.allBookingUsers.is_(True), permission("bookingUsers")).label(
                    "can_book"
                ),
                or_(data.c.allManagers.is_(True), permission("managers")).label(
                    "manager"
                ),
            ]
            if key == "Performer":
                contact = tables.relation(graph.get(key, "contact"))
                joined = joined.join(contact, contact.c.source_id == data.c.record_id)
                columns.append(contact.c.target_id.label("extra"))
            else:
                columns.append(data.c.capacity.label("extra"))
            query = (
                select(*columns)
                .select_from(joined)
                .where(
                    identity_table.c.deleted_at.is_(None),
                    section_id.c.deleted_at.is_(None),
                )
            )
            if ids is not None:
                query = query.where(data.c.record_id.in_(ids))
            rows = (await self.records.session.execute(query)).mappings()
            for row in rows:
                i = row["record_id"]
                name = row["name"]
                section_key = row["section"]
                section_name = row["section_name"]
                kind = row["kind"]
                zone = row["timeZone"]
                hours = row["workingHours"]
                shown = row["showInCalendar"]
                version = row["version"]
                creator = row["created_by_user_id"]
                can_book = row["can_book"]
                manager = row["manager"]
                extra = row["extra"]
                manage = admin or actor == creator or manager
                result[i] = ResourceTarget(
                    i,
                    key,
                    name,
                    section_key,
                    section_name,
                    kind,
                    1 if key == "Performer" else extra,
                    zone,
                    tuple(hours or ()),
                    shown if shown is not None else kind != "equipment",
                    manage or can_book,
                    manage,
                    version,
                    extra if key == "Performer" else None,
                )
        return result

    async def slots(
        self,
        *,
        window: Interval | None = None,
        pools: set[UUID] | None = None,
        reservation: UUID | None = None,
        task: UUID | None = None,
        tasks: set[UUID] | None = None,
    ) -> list[ReservedInterval]:
        graph, tables = await self.graph(), self.tables()
        occupied = tables.record(graph.definition("Occupancy"))
        source_id = occupied.c.record_id
        edges = {
            name: tables.relation(graph.get("Occupancy", name))
            for name in ("booking", "task", "resource", "performer")
        }
        sessions = tables.record(graph.definition("Booking"))
        booking_task = tables.relation(graph.get("Booking", "task"))
        contact = tables.relation(graph.get("Performer", "contact"))
        booking_identity = identity_table.alias()
        joined = occupied.join(identity_table, identity_table.c.id == source_id)
        for edge in edges.values():
            joined = joined.outerjoin(edge, edge.c.source_id == source_id)
        booking = edges["booking"].c.target_id
        joined = (
            joined.outerjoin(sessions, sessions.c.record_id == booking)
            .outerjoin(booking_identity, booking_identity.c.id == booking)
            .outerjoin(booking_task, booking_task.c.source_id == booking)
            .outerjoin(contact, contact.c.source_id == edges["performer"].c.target_id)
        )
        linked_task = func.coalesce(booking_task.c.target_id, edges["task"].c.target_id)
        target = func.coalesce(
            edges["resource"].c.target_id, edges["performer"].c.target_id
        )
        query = (
            select(
                source_id,
                identity_table.c.version,
                target,
                contact.c.target_id,
                occupied.c.startAt,
                occupied.c.scheduledEndAt,
                occupied.c.quantity,
                booking,
                linked_task,
                func.coalesce(sessions.c.name, occupied.c.name),
                func.coalesce(
                    booking_identity.c.created_by_user_id,
                    identity_table.c.created_by_user_id,
                ),
            )
            .select_from(joined)
            .where(
                identity_table.c.deleted_at.is_(None),
                booking_identity.c.deleted_at.is_(None),
            )
        )
        if pools is not None:
            query = query.where(
                or_(
                    edges["resource"].c.target_id.in_(pools),
                    contact.c.target_id.in_(pools),
                )
            )
        if reservation is not None:
            query = query.where(or_(booking == reservation, source_id == reservation))
        if task is not None:
            query = query.where(linked_task == task)
        if tasks is not None:
            query = query.where(linked_task.in_(tasks))
        if window is not None:
            query = query.where(
                occupied.c.startAt < window.end,
                occupied.c.scheduledEndAt > window.start,
            )
        result = await self.records.session.execute(
            query.order_by(occupied.c.startAt, source_id)
        )
        return [
            ReservedInterval(i, v, t, c, Interval(s, e), q, b, task_id, name, actor)
            for i, v, t, c, s, e, q, b, task_id, name, actor in result
        ]

    async def linked(self, key: str, field: str, record: UUID) -> UUID | None:
        graph = await self.graph()
        edge = self.tables().relation(graph.get(key, field))
        return await self.records.session.scalar(
            select(edge.c.target_id).where(edge.c.source_id == record)
        )

    async def user_for_contact(self, contact: UUID) -> UUID | None:
        graph = await self.graph()
        edge = self.tables().relation(graph.get("User", "contact"))
        return await self.records.session.scalar(
            select(edge.c.source_id)
            .join(identity_table, identity_table.c.id == edge.c.source_id)
            .where(edge.c.target_id == contact, identity_table.c.deleted_at.is_(None))
        )

    async def contacts_with_accounts(self, contacts: set[UUID]) -> set[UUID]:
        if not contacts:
            return set()
        edge = self.tables().relation((await self.graph()).get("User", "contact"))
        return set(
            await self.records.session.scalars(
                select(edge.c.target_id)
                .join(identity_table, identity_table.c.id == edge.c.source_id)
                .where(
                    edge.c.target_id.in_(contacts),
                    identity_table.c.deleted_at.is_(None),
                )
            )
        )

    async def record(self, key: str, record: UUID) -> RecordResult | None:
        graph = await self.graph()
        return await self.records.get(graph.definition(key), record)

    async def sections(self) -> dict[UUID, dict[str, object]]:
        table = self.tables().record((await self.graph()).definition("ResourceSection"))
        query = (
            select(table.c.record_id, table.c.name, table.c.kind)
            .join(identity_table, identity_table.c.id == table.c.record_id)
            .where(identity_table.c.deleted_at.is_(None))
            .order_by(table.c.name)
        )
        return {
            i: {"id": str(i), "name": name, "kind": kind}
            for i, name, kind in await self.records.session.execute(query)
        }

    async def configured_booking_owners(self) -> dict[UUID, bool]:
        columns = task_board_lists.c
        query = select(
            columns.list_id,
            columns.crm_options["manualBooking"].as_boolean(),
            func.cardinality(columns.resource_ids) > 0,
        ).where(columns.crm_owner.is_not(None))
        return {
            owner: bool(has_resources or manual)
            for owner, manual, has_resources in await self.records.session.execute(
                query
            )
            if has_resources or manual is not None
        }

    async def enabled_lists(self) -> dict[UUID, str]:
        table = self.tables().record((await self.graph()).definition("TaskList"))
        if "bookingEnabled" not in table.c:
            return {}
        query = (
            select(table.c.record_id, table.c.name)
            .join(identity_table, identity_table.c.id == table.c.record_id)
            .where(
                identity_table.c.deleted_at.is_(None),
                or_(
                    table.c.bookingEnabled.is_(True),
                    table.c.record_id.in_(
                        select(task_board_lists.c.list_id).where(
                            func.cardinality(task_board_lists.c.resource_ids) > 0
                        )
                    ),
                ),
            )
            .order_by(table.c.name)
        )
        return dict((await self.records.session.execute(query)).all())

    async def task_sources(self, task: UUID) -> tuple[set[UUID], set[str]]:
        graph = await self.graph()
        lists = self.tables().relation(graph.get("Task", "lists"))
        contexts = self.tables().relation(graph.get("Task", "contexts"))
        keys = {d.id: d.key for d in graph.get("Task", "contexts").targets}
        return set(
            (
                await self.records.session.scalars(
                    select(lists.c.target_id).where(lists.c.source_id == task)
                )
            ).all()
        ), {
            keys[i]
            for i in await self.records.session.scalars(
                select(contexts.c.target_object_id).where(contexts.c.source_id == task)
            )
        }

    async def assignments(self, tasks: set[UUID]) -> dict[UUID, set[UUID]]:
        result: dict[UUID, set[UUID]] = {}
        graph = await self.graph()
        for field in ("requestedResources", "requestedPerformers"):
            edge = self.tables().relation(graph.get("Task", field))
            query = (
                select(edge.c.source_id, edge.c.target_id)
                .join(identity_table, edge.c.target_id == identity_table.c.id)
                .where(
                    edge.c.source_id.in_(tasks), identity_table.c.deleted_at.is_(None)
                )
            )
            for task, target in await self.records.session.execute(query):
                result.setdefault(task, set()).add(target)
        return result

    async def has_task_reservation(self, task: UUID) -> bool:
        graph, tables = await self.graph(), self.tables()
        queries: list[ColumnElement[bool]] = []
        for key in ("Booking", "Occupancy"):
            edge = tables.relation(graph.get(key, "task"))
            queries.append(
                select(edge.c.source_id)
                .join(identity_table, identity_table.c.id == edge.c.source_id)
                .where(edge.c.target_id == task, identity_table.c.deleted_at.is_(None))
                .exists()
            )
        return bool(await self.records.session.scalar(select(or_(*queries))))

    async def require_future_released(self, task: UUID) -> None:
        graph = await self.graph()
        if not any(
            r.source.key == "Occupancy" and r.spec.key == "task" for r in graph.all()
        ):
            return
        if any(s.interval.end > datetime.now(UTC) for s in await self.slots(task=task)):
            raise FutureReservationsError

    async def eligible_sources(
        self, tasks: set[UUID], lists: set[UUID], objects: set[str]
    ) -> set[UUID]:
        if not tasks:
            return set()
        graph = await self.graph()
        list_edges = self.tables().relation(graph.get("Task", "lists"))
        contexts = graph.get("Task", "contexts")
        context_edges = self.tables().relation(contexts)
        object_ids = {d.id for d in contexts.targets if d.key in objects}
        disabled_lists = select(list_edges.c.source_id).where(
            list_edges.c.source_id.in_(tasks), list_edges.c.target_id.not_in(lists)
        )
        disabled_objects = select(context_edges.c.source_id).where(
            context_edges.c.source_id.in_(tasks),
            context_edges.c.target_object_id.not_in(object_ids),
        )
        return tasks - set(
            await self.records.session.scalars(disabled_lists.union(disabled_objects))
        )
