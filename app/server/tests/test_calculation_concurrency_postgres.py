"""Actual separate PG transactions prove component isolation and rollback."""

from __future__ import annotations

import asyncio
from decimal import Decimal
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.auth.errors import AuthenticationRequiredError
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.auth.session_lifecycle import SessionLifecycle
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.operation_scope import record_target as target_operation
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import relation_documents, scalar_document
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize(
    ("read", "independent_read"), [(True, False), (False, False), (False, True)]
)
def test_independent_parent_groups_in_same_dependency_component_are_parallel(
    *, read: bool, independent_read: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)
        projects = [
            await writer.create("CalcProject", {"name": name})
            for name in ("First", "Second")
        ]
        items: list[RecordResult] = []
        for project in projects:
            item = await writer.create("CalcItem", {"name": "Item", "amount": "1"})
            item = await set_test_project(harness, admin.id, item, project)
            items.append(await reader.get("CalcItem", item.id))
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            root = projects[0] if read else items[0]

            async def operation() -> None:
                if read:
                    assert (await reader.get("CalcProject", root.id)).values[
                        "total"
                    ] == Decimal(1)
                else:
                    await writer.update(
                        "CalcItem", root.id, root.version, {"amount": "10"}
                    )
                entered.set()
                await release.wait()

            with (
                record_operation(frozenset({root.object_key})),
                target_operation(
                    RecordReference(root.object_key, root.id),
                    fields=None if read else frozenset({"amount"}),
                ),
            ):
                await uow.execute(operation, read=read)

        task = asyncio.create_task(hold())
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            if independent_read:
                shown = await asyncio.wait_for(
                    reader.get("CalcProject", projects[1].id), timeout=2
                )
                assert shown.values["total"] == Decimal(1)
            else:
                second = items[1]
                updated = await asyncio.wait_for(
                    writer.update(
                        "CalcItem", second.id, second.version, {"amount": "20"}
                    ),
                    timeout=2,
                )
                assert updated.values["amount"] == Decimal(20)
            assert not task.done()
        finally:
            release.set()
            await task
        assert (await reader.get("CalcProject", projects[1].id)).values[
            "total"
        ] == Decimal(1 if independent_read else 20)
        assert (await reader.get("CalcProject", projects[0].id)).values[
            "total"
        ] == Decimal(1 if read else 10)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("read", [True, False])
def test_same_table_local_calculation_roots_do_not_serialize(*, read: bool) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        await apply_test_definitions(
            harness,
            [scalar_document({"enabled": True, "expression": "quantity * price"})],
        )
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)
        first, second = [
            await writer.create(
                "CalcScalar", {"name": name, "quantity": 1, "price": "3"}
            )
            for name in ("First", "Second")
        ]
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            async def operation() -> None:
                if read:
                    await reader.get("CalcScalar", first.id)
                else:
                    await writer.update(
                        "CalcScalar", first.id, first.version, {"quantity": 2}
                    )
                entered.set()
                await release.wait()

            with (
                record_operation(frozenset({"CalcScalar"})),
                target_operation(
                    RecordReference("CalcScalar", first.id),
                    fields=None if read else frozenset({"quantity"}),
                ),
            ):
                await uow.execute(operation, read=read)

        task = asyncio.create_task(hold())
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            updated = await asyncio.wait_for(
                writer.update("CalcScalar", second.id, second.version, {"quantity": 4}),
                timeout=2,
            )
            assert updated.values["total"] == Decimal(12)
            assert not task.done()
        finally:
            release.set()
            await task

    run_identity_scenario(scenario)


def test_one_session_parallel_record_writes_keep_logout_fence() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": key,
                    "titleField": "name",
                    "fields": {"name": {"type": "short_text"}},
                }
                for key in ("SessionA", "SessionB")
            ],
        )
        writer = await harness.container.get(RecordWriter)
        rows = [
            await writer.create(key, {"name": "Before"})
            for key in ("SessionA", "SessionB")
        ]
        login = await harness.container.get(LoginService)
        grant = await login.login("admin@example.com", password_value(), "parallel")
        access = await harness.container.get(SessionAccess)
        lifecycle = await harness.container.get(SessionLifecycle)
        entered: asyncio.Queue[None] = asyncio.Queue()
        release = asyncio.Event()

        async def write(index: int) -> None:
            row = rows[index]

            async def operation(actor: UUID) -> None:
                await writer.update(
                    row.object_key,
                    row.id,
                    row.version,
                    {"name": "After"},
                    actor_id=actor,
                )
                entered.put_nowait(None)
                await release.wait()

            with record_operation(frozenset({row.object_key})):
                await access.execute_actor(
                    grant.token, operation, csrf_token=grant.csrf_token, mutation=True
                )

        tasks = [asyncio.create_task(write(index)) for index in range(2)]
        logout: asyncio.Task[None] | None = None
        try:
            for _ in tasks:
                await asyncio.wait_for(entered.get(), timeout=2)
            logout = asyncio.create_task(
                lifecycle.logout(grant.token, grant.csrf_token)
            )
            done, _ = await asyncio.wait((logout,), timeout=0.1)
            assert not done
        finally:
            release.set()
            await asyncio.gather(*tasks)
            if logout is not None:
                await logout

        async def forbidden(_actor: UUID) -> None:
            pytest.fail("Revoked session entered a record operation")

        with (
            record_operation(frozenset({"SessionA"})),
            pytest.raises(AuthenticationRequiredError),
        ):
            await access.execute_actor(
                grant.token, forbidden, csrf_token=grant.csrf_token, mutation=True
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("read", [True, False])
def test_unrelated_component_write_finishes_while_other_operation_is_open(
    *, read: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        documents: list[dict[str, object]] = [
            {
                "formatVersion": 2,
                "key": key,
                "titleField": "name",
                "fields": {"name": {"type": "short_text"}},
            }
            for key in ("ParallelA", "ParallelB")
        ]
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)
        first = await writer.create("ParallelA", {"name": "Before"})
        second = await writer.create("ParallelB", {"name": "Before"})
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            async def operation() -> None:
                if read:
                    await reader.get("ParallelA", first.id)
                else:
                    await writer.update(
                        "ParallelA", first.id, first.version, {"name": "Held"}
                    )
                entered.set()
                await release.wait()

            with record_operation(frozenset({"ParallelA"})):
                await uow.execute(operation, read=read)

        task = asyncio.create_task(hold())
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            updated = await asyncio.wait_for(
                writer.update(
                    "ParallelB", second.id, second.version, {"name": "Independent"}
                ),
                timeout=2,
            )
            assert updated.values["name"] == "Independent"
            assert not task.done()
        finally:
            release.set()
            await task

    run_identity_scenario(scenario)


def test_overlapping_rollup_writes_preserve_both_updates() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        project = await writer.create("CalcProject", {"name": "Project"})
        first = await writer.create("CalcItem", {"name": "First", "amount": "1"})
        second = await writer.create("CalcItem", {"name": "Second", "amount": "2"})
        first = await set_test_project(harness, admin.id, first, project)
        second = await set_test_project(harness, admin.id, second, project)
        first, second = await asyncio.gather(
            reader.get("CalcItem", first.id), reader.get("CalcItem", second.id)
        )
        await asyncio.gather(
            writer.update("CalcItem", first.id, first.version, {"amount": "10"}),
            writer.update("CalcItem", second.id, second.version, {"amount": "20"}),
        )
        assert (await reader.get("CalcProject", project.id)).values["total"] == Decimal(
            30
        )

    run_identity_scenario(scenario)


def test_scoped_operation_rejects_outside_write_and_rolls_back() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": key,
                    "titleField": "name",
                    "fields": {"name": {"type": "short_text"}},
                }
                for key in ("ScopeA", "ScopeB")
            ],
        )
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)
        first = await writer.create("ScopeA", {"name": "Before"})
        second = await writer.create("ScopeB", {"name": "Before"})

        async def operation() -> None:
            await writer.update("ScopeA", first.id, first.version, {"name": "Rollback"})
            await writer.update(
                "ScopeB", second.id, second.version, {"name": "Forbidden"}
            )

        with (
            record_operation(frozenset({"ScopeA"})),
            pytest.raises(RuntimeError, match="declared dependency"),
        ):
            await uow.execute(operation)
        assert (await reader.get("ScopeA", first.id)).values["name"] == "Before"
        assert (await reader.get("ScopeB", second.id)).values["name"] == "Before"

    run_identity_scenario(scenario)
