"""Authenticated, recipient-only notification delivery and Task reminder settings."""

from typing import Annotated
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from mp_crm.api.auth_schemas import CommandModel
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.notification_center import NotificationCenter
from mp_crm.core.access.task_reminder_settings import (
    TaskReminderChange,
    TaskReminderSettings,
    TaskReminderSettingsState,
)
from mp_crm.core.execution.user_notifications import notification_categories
from mp_crm.records.task_reminders import ReminderRules

router = APIRouter(prefix="/api", tags=["Notifications"], route_class=DishkaRoute)
_TASK = frozenset({"Task"})


class ReminderRequest(CommandModel):
    revision: Annotated[UUID, Field(strict=False)] | None
    rules: ReminderRules = Field(strict=False)


class ReminderResponse(BaseModel):
    revision: UUID | None
    rules: ReminderRules
    has_deadline: bool = Field(alias="hasDeadline")


class AcknowledgeRequest(CommandModel):
    ids: list[Annotated[UUID, Field(strict=False)]] = Field(
        min_length=1, max_length=100
    )
    dismiss: bool = False


def _response(state: TaskReminderSettingsState) -> ReminderResponse:
    return ReminderResponse(
        revision=state.schedule.revision if state.schedule else None,
        rules=state.schedule.rules if state.schedule else (),
        hasDeadline=state.has_deadline,
    )


@router.get("/records/Task/{task_id}/reminders")
async def reminder_settings(
    task_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    settings: FromDishka[TaskReminderSettings],
) -> ReminderResponse:
    return _response(
        await boundary.execute(
            request,
            lambda actor: settings.get(actor, task_id),
            record_objects=_TASK,
            read=True,
        )
    )


@router.put("/records/Task/{task_id}/reminders")
async def save_reminder_settings(
    task_id: UUID,
    payload: ReminderRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    settings: FromDishka[TaskReminderSettings],
) -> ReminderResponse:
    return _response(
        await boundary.execute(
            request,
            lambda actor: settings.replace(
                actor, TaskReminderChange(task_id, payload.revision, payload.rules)
            ),
            record_objects=_TASK,
            mutation=True,
        )
    )


@router.get("/notifications")
async def notifications(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    center: FromDishka[NotificationCenter],
    offset: Annotated[int | None, Query(ge=0)] = None,
) -> dict[str, object]:
    entries, next_offset = await boundary.execute(
        request, lambda actor: center.page(actor, offset or 0), read=True
    )
    unread = await boundary.execute(request, center.unread_count, read=True)
    return {
        "unreadCount": unread,
        **({"nextOffset": next_offset} if offset is not None else {}),
        "items": [
            {
                "id": str(entry.id),
                "kind": entry.kind,
                "categories": notification_categories(entry),
                "createdAt": entry.created_at.isoformat(),
                "read": entry.read,
                "payload": {
                    k: v for k, v in entry.payload.items() if k != "categories"
                },
            }
            for entry in entries
        ],
    }


@router.post("/notifications/acknowledge", status_code=204)
async def acknowledge_notifications(
    payload: AcknowledgeRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    center: FromDishka[NotificationCenter],
) -> None:
    await boundary.execute(
        request,
        lambda actor: center.acknowledge(
            actor, tuple(payload.ids), dismiss=payload.dismiss
        ),
        mutation=True,
    )


class FavoriteChange(CommandModel):
    enabled: bool


@router.get("/notifications/favorites/{object_key}/{record_id}")
async def favorite_state(
    object_key: str,
    record_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    center: FromDishka[NotificationCenter],
) -> dict[str, bool]:
    return {
        "enabled": await boundary.execute(
            request,
            lambda actor: center.favorite(actor, object_key, record_id, enabled=None),
            record_objects=frozenset({object_key}),
            read=True,
        )
    }


@router.put("/notifications/favorites/{object_key}/{record_id}")
async def set_favorite(  # noqa: PLR0913 -- two route keys and injected HTTP services
    object_key: str,
    record_id: UUID,
    payload: FavoriteChange,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    center: FromDishka[NotificationCenter],
) -> dict[str, bool]:
    return {
        "enabled": await boundary.execute(
            request,
            lambda actor: center.favorite(
                actor, object_key, record_id, enabled=payload.enabled
            ),
            record_objects=frozenset({object_key}),
            mutation=True,
        )
    }


@router.post("/notifications/read-all", status_code=204)
async def read_all_notifications(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    center: FromDishka[NotificationCenter],
) -> None:
    await boundary.execute(request, center.mark_all_read, mutation=True)
