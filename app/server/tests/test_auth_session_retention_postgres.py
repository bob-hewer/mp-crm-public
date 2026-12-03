"""Session admission bounds obsolete auth rows without blocking active sessions."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.auth.login_service import LoginService
from mp_crm.orm.auth.tables import authentication_tables
from mp_crm.records.registry import Registry
from mp_crm.records.storage import record_table
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
EXPIRED_COUNT = 130
REMAINING_AFTER_BATCH = 2


def test_login_reclaims_expired_sessions_and_csrf_in_bounded_batches() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        registry = await harness.container.get(Registry)
        now = datetime.now(UTC)
        expired_ids = [uuid4() for _ in range(EXPIRED_COUNT)]
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, "User")
            tables = authentication_tables(record_table(definition))
            await connection.execute(
                tables.sessions.insert(),
                [
                    {
                        "id": record_id,
                        "user_id": admin.id,
                        "credential_version": 1,
                        "token_hash": record_id.bytes * 2,
                        "created_at": now - timedelta(days=2),
                        "last_seen_at": now - timedelta(days=2),
                        "idle_expires_at": now - timedelta(days=1),
                        "absolute_expires_at": now - timedelta(hours=1),
                        "revoked_at": now - timedelta(days=1) if index % 2 else None,
                        "remember_me": False,
                    }
                    for index, record_id in enumerate(expired_ids)
                ],
            )
            await connection.execute(
                tables.csrf.insert(),
                [
                    {
                        "session_id": record_id,
                        "token_hash": record_id.bytes * 2,
                        "created_at": now - timedelta(days=2),
                    }
                    for record_id in expired_ids
                ],
            )
        login = await harness.container.get(LoginService)
        async with harness.database.engine.begin() as locked:
            await locked.execute(
                select(tables.sessions.c.id)
                .where(tables.sessions.c.id == expired_ids[0])
                .with_for_update()
            )
            grant = await login.login(
                "admin@example.com", password_value(), "retention"
            )
            async with harness.database.engine.connect() as connection:
                remaining = set(
                    (
                        await connection.execute(
                            select(tables.sessions.c.id).where(
                                tables.sessions.c.id.in_(expired_ids)
                            )
                        )
                    ).scalars()
                )
                assert len(remaining) == REMAINING_AFTER_BATCH
                assert expired_ids[0] in remaining
                csrf = set(
                    (
                        await connection.execute(
                            select(tables.csrf.c.session_id).where(
                                tables.csrf.c.session_id.in_(expired_ids)
                            )
                        )
                    ).scalars()
                )
                assert csrf == remaining
        await login.login("admin@example.com", password_value(), "retention-again")
        async with harness.database.engine.connect() as connection:
            ids = set(
                (await connection.execute(select(tables.sessions.c.id))).scalars()
            )
            assert not ids.intersection(expired_ids)
            assert grant.context.session.id in ids

    run_identity_scenario(scenario)
