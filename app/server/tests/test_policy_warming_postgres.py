"""Explicit PostgreSQL/Redis warming: reads consume, never populate."""

from __future__ import annotations

from typing import TYPE_CHECKING

from tests.test_auth_postgres import run_http_scenario
from tests.test_policy_inputs_cache_postgres import (
    assert_equivalent,
    cache_fixture,
    measure_resolve,
)

if TYPE_CHECKING:
    from uuid import UUID

    import httpx

    from tests.test_identity_postgres import IdentityHarness


def test_explicit_warm_pages_remove_inputs_and_reads_never_fill() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:
            cold, statements, _elapsed = await measure_resolve(fixture)
            assert any("access_role_permission" in sql for sql in statements)
            assert fixture.probe.puts == []
            cursor = None
            pages = 0
            while True:

                async def page(start: UUID | None = cursor) -> UUID | None:
                    return await fixture.policies.warm_policy_inputs_page(
                        start, limit=1
                    )

                cursor = await fixture.uow.execute(page, read=True)
                if cursor is None:
                    break
                pages += 1
            assert pages > 1
            assert fixture.probe.puts
            writes = len(fixture.probe.puts)
            hot, statements, _elapsed = await measure_resolve(fixture)
            assert_equivalent(hot, cold)
            assert not any("access_role_permission" in sql for sql in statements)
            assert not any("access_group_member" in sql for sql in statements)
            assert len(fixture.probe.puts) == writes

    run_http_scenario(scenario)
