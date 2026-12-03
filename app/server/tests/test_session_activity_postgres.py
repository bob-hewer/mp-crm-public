"""A heartbeat persists one session without republishing unrelated authorization."""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.auth.errors import AuthenticationRequiredError
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.prepared_sessions import session_pointer
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.security.auth_tokens import token_digest
from tests.test_identity_postgres import run_identity_scenario
from tests.test_prepared_api_identities_postgres import prepared_case, ready_session

if TYPE_CHECKING:
    from mp_crm.orm.auth.session_repository import SessionRepository
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
SIBLING_SESSIONS = 25


def test_one_touch_among_many_sessions_retries_and_cannot_undo_logout() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with prepared_case(harness) as case:
            runtime = case.runtime
            before = await ready_session(case)
            repository = cast(
                "SessionRepository", await harness.container.get(ISessionRepository)
            )
            uow = await harness.container.get(IUnitOfWork)
            digests = [token_digest(case.token)]

            async def seed() -> None:
                for _ in range(SIBLING_SESSIONS):
                    digest = token_digest(str(uuid4()))
                    digests.append(digest)
                    await repository.create(replace(before.session, id=uuid4()), digest)

            await uow.execute(seed)
            await runtime.changed()
            pointers = {
                digest: await case.publications.read(session_pointer(digest))
                for digest in digests
            }
            assert all(pointers.values())
            async with harness.database.engine.connect() as connection:
                revisions = await read_revisions(connection)
            touched = replace(
                before.session,
                last_seen_at=before.session.last_seen_at + timedelta(seconds=1),
                idle_expires_at=before.session.idle_expires_at + timedelta(seconds=1),
            )
            runtime.sessions.queue_touch(touched)
            with (
                patch.object(
                    runtime.sessions, "publish_touch", side_effect=AccessSchemaError
                ),
                pytest.raises(AccessSchemaError),
            ):
                await runtime.refresh()
            with (
                patch.object(
                    runtime,
                    "_prepare_source",
                    side_effect=AssertionError("No full scan"),
                ),
                patch.object(
                    runtime, "_warm_actor", side_effect=AssertionError("No ACL warm")
                ),
                patch.object(
                    runtime,
                    "_publish_sessions",
                    side_effect=AssertionError("No session fan-out"),
                ),
            ):
                await runtime.refresh()
                runtime.sessions.queue_touch(before.session)
                await runtime.refresh()
            assert (
                await ready_session(case)
            ).session.last_seen_at == touched.last_seen_at
            assert {
                digest: await case.publications.read(session_pointer(digest))
                for digest in digests
            } == pointers
            async with harness.database.engine.connect() as connection:
                assert await read_revisions(connection) == revisions

            async def revoke() -> None:
                await repository.revoke(before.session.id, datetime.now(UTC))

            await uow.execute(revoke)
            await runtime.changed()
            # A delayed liveness publisher has no authority to restore the login.
            await runtime.sessions.publish_touch(token_digest(case.token), touched)
            runtime.sessions.queue_touch(touched)
            with patch.object(
                runtime.sessions,
                "publish_touch",
                side_effect=AssertionError("Revoked SQL row must not publish"),
            ):
                await runtime.refresh()
            with pytest.raises(AuthenticationRequiredError):
                await ready_session(case)

    run_identity_scenario(scenario, timeout=60)
