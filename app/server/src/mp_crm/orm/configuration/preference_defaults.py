"""Applied instance preference defaults, installed and changed only by publication."""

import json
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Column,
    Integer,
    MetaData,
    Table,
    select,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

if TYPE_CHECKING:
    from mp_crm.core.execution.models import JobRequest
from mp_crm.core.execution.task_notification_schedule import TaskNotificationScheduler
from mp_crm.orm.execution.cache_revisions import bump_revisions
from mp_crm.orm.execution.enqueue import MAX_ENQUEUE_REQUESTS, enqueue_jobs
from mp_crm.orm.presentation.tables import preferences
from mp_crm.presentation.preference_scopes import (
    effective_preferences,
    merge_preferences,
    validate_instance_preferences,
)
from mp_crm.presentation.preferences import DEFAULTS
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table

DEFAULTS_METADATA = MetaData()
instance_preferences = Table(
    "mp_configuration_preference_defaults",
    DEFAULTS_METADATA,
    Column("singleton", Integer, primary_key=True),
    Column("revision", BigInteger, nullable=False),
    Column("overrides", JSONB, nullable=False),
    CheckConstraint("singleton = 1", name="ck_mp_preference_defaults_singleton"),
)


async def install_instance_preferences(connection: AsyncConnection) -> None:
    await connection.run_sync(DEFAULTS_METADATA.create_all)
    if await connection.scalar(select(instance_preferences.c.singleton)) is None:
        await connection.execute(
            instance_preferences.insert().values(singleton=1, revision=0, overrides={})
        )


async def read_instance_preferences(
    executor: AsyncConnection | AsyncSession,
) -> dict[str, object]:
    return validate_instance_preferences(
        await executor.scalar(select(instance_preferences.c.overrides))
    )


async def preference_baseline(
    executor: AsyncConnection | AsyncSession,
) -> tuple[int, dict[str, object]]:
    revision, overrides = (
        await executor.execute(
            select(instance_preferences.c.revision, instance_preferences.c.overrides)
        )
    ).one()
    return int(revision), merge_preferences(
        DEFAULTS, validate_instance_preferences(overrides)
    )


async def write_instance_preferences(
    executor: AsyncConnection | AsyncSession, value: object
) -> None:
    overrides = validate_instance_preferences(value)
    _, before = await preference_baseline(executor)
    changed = await executor.scalar(
        update(instance_preferences)
        .where(
            instance_preferences.c.singleton == 1,
            instance_preferences.c.overrides != overrides,
        )
        .values(overrides=overrides, revision=instance_preferences.c.revision + 1)
        .returning(instance_preferences.c.revision)
    )
    if changed is not None:
        await bump_revisions(executor, {"preferences"})
        after = merge_preferences(DEFAULTS, overrides)
        if any(
            before.get(key) != after.get(key)
            for key in ("timeZone", "taskDayStart", "taskCalendar")
        ):
            await _schedule_inherited_digests(executor, before, after)


async def _schedule_inherited_digests(
    executor: AsyncConnection | AsyncSession,
    before: dict[str, object],
    after: dict[str, object],
) -> None:
    users = record_table(await Registry().get(executor, "User"))
    rows = await executor.stream(
        select(users.c.record_id, preferences.c.values_json)
        .join(identity_table, identity_table.c.id == users.c.record_id)
        .outerjoin(preferences, preferences.c.user_id == users.c.record_id)
        .where(
            identity_table.c.deleted_at.is_(None),
            users.c.blockedAt.is_(None),
            users.c.accountType == "human",
        )
        .order_by(users.c.record_id)
    )
    now = datetime.now(UTC)
    async for batch in rows.partitions(MAX_ENQUEUE_REQUESTS):
        requests: list[JobRequest] = []
        for key, raw in batch:
            private: dict[str, object] = json.loads(raw) if raw else {}
            request = TaskNotificationScheduler.next_digest_request(
                key,
                effective_preferences(private, before),
                effective_preferences(private, after),
                now,
            )
            if request is not None:
                requests.append(request)
        await enqueue_jobs(executor, tuple(requests))
