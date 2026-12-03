"""Ready session reads bind prepared authority without SQL or compilation."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.access.models import Permission, PolicyState
from mp_crm.core.access.operation_state import prepared_operation_state
from mp_crm.core.auth.errors import AuthenticationRequiredError, CsrfRejectedError
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.auth.prepared_sessions import PreparedSessions
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.cache.applied_domain import applied_domain
from mp_crm.core.cache.policy_inputs_snapshot import (
    PolicyInputsCacheContext,
    encode_policy_inputs,
    policy_inputs_key,
)
from mp_crm.core.cache.publication import PublicationStore
from mp_crm.core.cache.shared import SharedCache
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.prepared_codec import prepared_key
from mp_crm.records.publication_context import MetadataPublicationChangedError
from mp_crm.security.auth_tokens import create_token, token_digest
from tests.test_effective_acl_cache import definition_with_fields
from tests.test_session_auth_snapshot import fixture

if TYPE_CHECKING:
    from collections.abc import Sequence
    from uuid import UUID

    from mp_crm.core.access.access_plan import PreparedAccessPlan


class MemoryPublication:
    def __init__(self) -> None:
        self.data: dict[str, bytes] = {}
        self.deadlines: dict[str, int] = {}
        self.time = 0

    async def get(self, key: str, /) -> bytes | None:
        return self.data.get(key) if self.deadlines.get(key, 0) > self.time else None

    async def put(self, key: str, value: bytes, ttl_ms: int, /) -> bool:
        self.data[key] = value
        self.deadlines[key] = self.time + ttl_ms
        return True

    async def invalidate(self, key: str, /) -> bool:
        self.data.pop(key, None)
        return True

    async def publish(
        self,
        key: str,
        expected: bytes | None,
        value: bytes,
        dependencies: Sequence[str],
        ttl_ms: int,
        /,
    ) -> bool:
        if await self.get(key) != expected or any(
            [await self.get(item) is None for item in dependencies]
        ):
            return False
        return await self.put(key, value, ttl_ms)

    async def publish_fenced(  # noqa: PLR0913 - mirror the atomic backend protocol
        self,
        key: str,
        value: bytes,
        dependencies: Sequence[str],
        ttl_ms: int,
        fence: str,
        generation: bytes,
        /,
    ) -> bool:
        if self.data.get(fence, b"") > generation or any(
            [await self.get(item) is None for item in dependencies]
        ):
            return False
        self.data[fence] = generation
        return await self.put(key, value, ttl_ms)


def test_read_uses_only_published_auth_and_expires_pointer_without_refresh() -> None:  # noqa: PLR0915 - sequential publication lifecycle
    async def scenario() -> None:  # noqa: PLR0915 - sequential publication lifecycle
        now, value, _ = fixture()
        csrf_token = create_token()
        value = replace(value, csrf_digests=(token_digest(csrf_token),))
        token = create_token()
        digest = token_digest(token)
        backend = MemoryPublication()
        cache = SharedCache(backend, "prepared_session_test", 1)
        owner = PreparedSessions(
            cache, PublicationStore(backend, "prepared_session_test", 1)
        )
        definition = definition_with_fields(10)
        catalogue = CalculationCatalogue((definition,))
        domain = applied_domain(catalogue.definitions)
        stamp = AppliedPublicationStamp(
            1, domain.source_revision, domain.identity_revision
        )
        policy = PolicyState(1, (Permission(definition.key, "*", "all"),))
        value = replace(
            value, metadata_stamp=stamp, policy_revision=1, access_schema_revision=8
        )
        await cache.put(prepared_key(stamp), b"prepared", ttl_seconds=60)
        context = PolicyInputsCacheContext(value.user.id, 1, 8)
        await cache.put(
            policy_inputs_key(context),
            encode_policy_inputs(policy, (), context),
            ttl_seconds=60,
        )
        authorizer = RecordAuthorization(MagicMock(), MagicMock())
        ready: dict[tuple[object, ...], PreparedAccessPlan] = {}
        for key, payload in authorizer.warm_prepared_actor(
            ready,
            value.user.id,
            policy,
            administrator=False,
            groups=(),
            definitions=catalogue.definitions,
        ):
            await cache.put(key, payload, ttl_seconds=60)
        owner.configure_metadata(AsyncMock(return_value=catalogue))
        assert await owner.publish(digest, value) is not None
        uow = MagicMock()
        uow.execute = AsyncMock(side_effect=AssertionError("SQL UoW entered"))
        access = SessionAccess(
            uow,
            MagicMock(),
            MagicMock(),
            MagicMock(now=lambda: now),
            AuthenticationPolicy(),
        )
        access.configure_prepared_reads(owner, owner.prepare_actor)

        async def operation(actor: UUID) -> PolicyState:
            state = prepared_operation_state()
            assert state is not None
            assert state.accounts[actor] is not None
            assert state.graph is catalogue.active_relations
            return state.policies[actor]

        with (
            patch(
                "mp_crm.relations.graph.RelationGraph.__init__",
                side_effect=AssertionError,
            ),
            patch(
                "mp_crm.core.access.authorization.compile_access_plan",
                side_effect=AssertionError,
            ),
        ):
            assert await access.execute_actor(token, operation, read=True) == policy
            assert (
                await access.execute_actor(
                    token, operation, read=True, mutation=True, csrf_token=csrf_token
                )
                == policy
            )
            with pytest.raises(CsrfRejectedError):
                await access.execute_actor(
                    token,
                    operation,
                    read=True,
                    mutation=True,
                    csrf_token=create_token(),
                )
        raced = AsyncMock(side_effect=[MetadataPublicationChangedError(), policy])
        assert await access.execute_actor(token, raced, read=True) == policy
        assert raced.await_count == len(["metadata changed", "retry succeeded"])
        uow.execute.assert_not_awaited()
        assert prepared_operation_state() is None
        backend.time = 1001
        with pytest.raises(AccessSchemaError):
            await access.execute_actor(token, operation, read=True)
        assert (
            await owner.publish(
                digest,
                replace(
                    value,
                    user=replace(
                        value.user, values={**value.user.values, "blockedAt": now}
                    ),
                ),
            )
            is not None
        )
        with pytest.raises(AuthenticationRequiredError):
            await access.execute_actor(token, operation, read=True)

        owner.configure_observer_lease()
        owner.select_observer_generation(b"current")
        assert await owner.publish(digest, value) is not None
        assert await owner.renew_observer(b"current")
        assert await access.execute_actor(token, operation, read=True) == policy
        backend.time += 501
        with pytest.raises(AccessSchemaError):
            await access.execute_actor(token, operation, read=True)
        owner.select_observer_generation(b"different")
        assert (
            await owner.publish(
                digest,
                replace(
                    value,
                    user=replace(
                        value.user, values={**value.user.values, "blockedAt": now}
                    ),
                ),
            )
            is not None
        )
        assert await owner.renew_observer(b"different")
        with pytest.raises(AuthenticationRequiredError):
            await access.execute_actor(token, operation, read=True)
        owner.select_observer_generation(b"current")
        # Late producers remain fenced after the short readiness lease expires.
        assert not await owner.renew_observer(b"current")
        assert await owner.publish(digest, value) is None
        backend.time += 501
        assert not await owner.renew_observer(b"current")
        assert await owner.publish(digest, value) is None

    asyncio.run(scenario())
