"""The daily digest counts planned intervals using ordinary authorized filters."""

import asyncio
from datetime import UTC, datetime, time, timedelta
from pathlib import Path
from typing import cast
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.task_notification_schedule import (
    TaskNotificationScheduler,
    digest_on,
)
from mp_crm.core.execution.user_notifications import IUserNotificationRepository
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.presentation.preferences import PreferenceState
from mp_crm.records.definitions import parse_definition, read_object_resources
from mp_crm.records.filter_matcher import matches_filters
from mp_crm.records.filters import parse_filters
from mp_crm.records.task_reminders import ITaskReminderRepository
from mp_crm.workers.task_notification import TaskNotificationHandler
from tests.workspace_access_support import crm_policy


@pytest.mark.parametrize("zone_name", ["UTC", "Europe/Moscow"])
def test_digest_today_uses_planned_time_and_keeps_deadline_overdue(
    zone_name: str,
) -> None:
    path = Path(__file__).parents[2] / "resources/server/metadata/system/objects/Task"
    definition = parse_definition(read_object_resources(path))
    actor = uuid4()
    decision = RecordDecision(
        definition,
        crm_policy(1, (Permission("Task", "read", "all"),)),
        actor_id=actor,
    )
    now = datetime(2026, 11, 28, 22, tzinfo=UTC)
    zone = ZoneInfo(zone_name)
    day = now.astimezone(zone).date()
    start = datetime.combine(day, time(), zone)
    noon = start + timedelta(hours=12)
    rows: list[dict[str, object]] = [
        {"completed": False, "dueAt": noon.isoformat()},
        {"completed": False, "startAt": noon.isoformat()},
        {
            "completed": False,
            "startAt": (start - timedelta(days=1)).isoformat(),
            "scheduledEndAt": (start + timedelta(days=1)).isoformat(),
        },
        {"completed": False, "dueAt": (noon - timedelta(days=1)).isoformat()},
        {"completed": True, "startAt": noon.isoformat()},
        {
            "completed": False,
            "startAt": (start - timedelta(days=1)).isoformat(),
            "scheduledEndAt": start.isoformat(),
        },
        {"completed": False, "startAt": (start + timedelta(days=1)).isoformat()},
    ]

    async def count(user_id: UUID, key: str, raw: object) -> int:
        assert user_id == actor
        assert key == "Task"
        filters = parse_filters(raw, definition)
        return sum(matches_filters(filters, row, definition) for row in rows)

    authorization = AsyncMock(spec=RecordAuthorization)
    authorization.resolve.return_value = decision
    queries = AsyncMock(spec=AuthorizedRecordQueries)
    queries.count.side_effect = count
    preferences = AsyncMock(spec=IPreferenceRepository)
    preferences.get.return_value = PreferenceState(
        1, {"timeZone": zone_name, "taskCalendar": {"dailyDigest": True}}
    )
    notifications = AsyncMock(spec=IUserNotificationRepository)
    scheduler = AsyncMock(spec=TaskNotificationScheduler)
    handler = TaskNotificationHandler(
        cast("RecordAuthorization", authorization),
        cast("RecordScope", AsyncMock(spec=RecordScope)),
        cast("AuthorizedRecordQueries", queries),
        cast("ITaskReminderRepository", AsyncMock(spec=ITaskReminderRepository)),
        cast("IUserNotificationRepository", notifications),
        cast("IPreferenceRepository", preferences),
        cast("TaskNotificationScheduler", scheduler),
    )
    delivery = digest_on(day, (zone_name, time(9)))
    with patch("mp_crm.workers.task_notification.datetime", wraps=datetime) as clock:
        clock.now.return_value = now
        asyncio.run(
            handler.execute(
                ExecutionContext(actor, actor, uuid4()),
                delivery.model_dump(mode="json"),
            )
        )

    notifications.deliver.assert_awaited_once_with(
        actor,
        "task_digest",
        day.isoformat(),
        {"day": day.isoformat(), "today": 2, "overdue": 1, "policyRevision": 1},
    )
    scheduler.enqueue_digest.assert_awaited_once_with(
        actor, digest_on(day + timedelta(days=1), (zone_name, time(9)))
    )
