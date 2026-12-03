"""Resource scheduling endpoints sharing the authenticated session boundary."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.resource_calendar import ResourceCalendar
from mp_crm.core.access.resource_reservations import Reservations
from mp_crm.core.access.task_resources import (
    Assignment,
    ResourceBacklog,
    TaskResources,
    WipPreview,
)
from mp_crm.core.access.user_contact import UserContact
from mp_crm.records.resource_booking import (
    RESOURCE_OBJECTS,
    Availability,
    CalendarWindow,
    ContactLink,
    Fences,
    ReservationChange,
)

router = APIRouter(prefix="/api", tags=["Task planning"], route_class=DishkaRoute)


@router.get("/task-planning/resources")
async def resources(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    c: FromDishka[ResourceCalendar],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: c.catalog(actor),
        read=True,
        record_objects=RESOURCE_OBJECTS | {"Task", "TaskList", "User", "Contact"},
    )


@router.post("/task-planning/resource-calendar/query")
async def resource_calendar(
    payload: CalendarWindow,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    c: FromDishka[ResourceCalendar],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: c.calendar(actor, payload),
        read=True,
        record_objects=RESOURCE_OBJECTS | {"Task", "TaskList", "User", "Contact"},
    )


@router.post("/task-planning/availability")
async def availability(
    payload: Availability,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    c: FromDishka[ResourceCalendar],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: c.available(actor, payload),
        read=True,
        record_objects=RESOURCE_OBJECTS | {"Task", "TaskList", "User", "Contact"},
    )


@router.get("/task-planning/reservations/{identifier}")
async def reservation(
    identifier: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    c: FromDishka[Reservations],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: c.get(actor, identifier),
        read=True,
        record_objects=RESOURCE_OBJECTS | {"Task", "TaskList", "User", "Contact"},
    )


@router.post("/task-planning/reservations")
async def reserve(
    payload: ReservationChange,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    c: FromDishka[Reservations],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: c.write(actor, None, payload),
        mutation=True,
        record_objects=RESOURCE_OBJECTS | {"Task", "TaskList", "User", "Contact"},
    )


@router.put("/task-planning/reservations/{identifier}")
async def change_reservation(
    identifier: UUID,
    payload: ReservationChange,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    c: FromDishka[Reservations],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: c.write(actor, identifier, payload),
        mutation=True,
        record_objects=RESOURCE_OBJECTS | {"Task", "TaskList", "User", "Contact"},
    )


@router.delete("/task-planning/reservations/{identifier}")
async def release(
    identifier: UUID,
    payload: Fences,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    c: FromDishka[Reservations],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: c.write(actor, identifier, payload),
        mutation=True,
        record_objects=RESOURCE_OBJECTS | {"Task", "TaskList", "User", "Contact"},
    )


@router.get("/iam/users/{identifier}/contact")
async def user_contact(
    identifier: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[UserContact],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.contact(actor, identifier),
        read=True,
        record_objects=frozenset({"User", "Contact"}),
    )


@router.put("/iam/users/{identifier}/contact")
async def set_user_contact(
    identifier: UUID,
    payload: ContactLink,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[UserContact],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.contact(actor, identifier, payload),
        mutation=True,
        record_objects=frozenset({"User", "Contact"}),
    )


@router.get("/task-planning/tasks/{identifier}/reservations")
async def task_reservations(
    identifier: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[Reservations],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.by_task(actor, identifier),
        read=True,
        record_objects=RESOURCE_OBJECTS | {"Task"},
    )


@router.get("/task-planning/booking-sources")
async def booking_sources(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[ResourceCalendar],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: service.sources(actor), read=True
    )


@router.get("/task-planning/tasks/{identifier}/resources")
async def assigned_resources(
    identifier: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[TaskResources],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: service.assigned(actor, identifier), read=True
    )


@router.put("/task-planning/tasks/{identifier}/resources")
async def assign_resources(
    identifier: UUID,
    payload: Assignment,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[TaskResources],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.assigned(actor, identifier, payload),
        mutation=True,
        record_objects=RESOURCE_OBJECTS | {"Task"},
    )


@router.post("/task-planning/tasks/{identifier}/wip-preview")
async def preview_wip(
    identifier: UUID,
    payload: WipPreview,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[TaskResources],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: service.preview(actor, identifier, payload), read=True
    )


@router.post("/task-planning/resource-backlog")
async def resource_backlog(
    payload: ResourceBacklog,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[TaskResources],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: service.backlog(actor, payload), read=True
    )
