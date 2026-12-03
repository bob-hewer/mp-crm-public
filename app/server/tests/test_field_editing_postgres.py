"""Field priority and last-commit semantics on isolated PostgreSQL schemas."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import IdentityConflictError
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.user_profile_editor import UserProfileEditor
from mp_crm.records.errors import VersionConflictError
from mp_crm.records.field_editing import (
    EDIT_TOKENS,
    OCCUPIED,
    FieldAddress,
    IFieldEditingRepository,
)
from mp_crm.records.models import RecordResult
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def save(  # noqa: PLR0913 - explicit actor, address and token test contract
    writer: UserProfileEditor,
    actor: UUID,
    record: RecordResult,
    address: FieldAddress,
    token: str,
    value: str,
) -> RecordResult:
    context = EDIT_TOKENS.set({address.key: token})
    try:
        return await writer.update(
            actor, record.id, record.version, {address.field_key: value}
        )
    finally:
        EDIT_TOKENS.reset(context)


def test_priority_ejects_without_saving_and_fences_late_patch() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        first = await harness.bootstrap()
        second = await (await harness.container.get(UserAdministration)).create(
            first.id,
            email="second@example.com",
            display_name="Second",
            password=password_value(),
        )
        address = FieldAddress("User", second.id, "displayName")
        editing = await harness.container.get(FieldEditing)
        writer = await harness.container.get(UserProfileEditor)
        connections = [uuid4(), uuid4()]
        tokens = [str(uuid4()), str(uuid4())]
        await editing.command(first.id, connections[0], address, tokens[0], "begin")
        await editing.command(second.id, connections[1], address, tokens[1], "begin")
        with pytest.raises(VersionConflictError, match=OCCUPIED):
            await editing.command(
                second.id, connections[1], address, tokens[1], "priority"
            )
        await editing.command(first.id, connections[0], address, tokens[0], "priority")
        snapshot = await editing.snapshot(first.id, address)
        assert snapshot["revoked"] == [tokens[1]]
        projected = cast("dict[str, object]", snapshot["record"])
        assert projected["version"] == second.version
        assert cast("dict[str, object]", projected["values"])["displayName"] == "Second"
        with pytest.raises(VersionConflictError, match=OCCUPIED):
            await save(writer, second.id, second, address, tokens[1], "Rejected")
        with pytest.raises(VersionConflictError, match=OCCUPIED):
            await editing.command(
                second.id, connections[1], address, tokens[1], "begin"
            )
        committed = await save(writer, first.id, second, address, tokens[0], "Accepted")
        assert committed.values["displayName"] == "Accepted"
        assert committed.version == second.version + 1
        assert (await editing.snapshot(first.id, address))["editors"] == []
        assert (await editing.snapshot(first.id, address))["exclusive"] is None

    run_identity_scenario(scenario)


def test_relation_last_commit_and_priority_fence_both_ends() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        writer = await harness.container.get(RecordWriter)
        commands = await harness.container.get(AuthorizedRecordCommands)
        editing = await harness.container.get(FieldEditing)
        authorization = await harness.container.get(RecordAuthorization)
        projects = [
            await writer.create("CalcProject", {"name": key}) for key in ("A", "B")
        ]
        item = await writer.create(
            "CalcItem", {"name": "Item", "amount": "1.00", "status": "paid"}
        )
        uow = await harness.container.get(IUnitOfWork)
        decision = await uow.execute(
            lambda: authorization.resolve(actor.id, "CalcItem"), read=True
        )
        revision = decision.model_revision
        address = FieldAddress("CalcItem", item.id, "project")
        tokens = [str(uuid4()), str(uuid4())]
        for token in tokens:
            await editing.command(actor.id, uuid4(), address, token, "begin")
        for token, project in zip(tokens, projects, strict=True):
            context = EDIT_TOKENS.set({address.key: token})
            try:
                await commands.update(
                    actor.id,
                    "CalcItem",
                    item.id,
                    RecordPatch(item.version, revision, {"project": str(project.id)}),
                )
            finally:
                EDIT_TOKENS.reset(context)
        assert (await editing.snapshot(actor.id, address))["value"] == str(
            projects[1].id
        )
        inverse = FieldAddress("CalcProject", projects[1].id, "items")
        connection, token = uuid4(), str(uuid4())
        await editing.command(actor.id, connection, inverse, token, "begin")
        await editing.command(actor.id, connection, inverse, token, "priority")
        # Replacing from the source must honor the inverse collection's fence.
        snapshot = await editing.snapshot(actor.id, address)
        version = cast("dict[str, object]", snapshot["record"])["version"]
        with pytest.raises(VersionConflictError, match=OCCUPIED):
            await commands.update(
                actor.id,
                "CalcItem",
                item.id,
                RecordPatch(cast("int", version), revision, {"project": None}),
            )
        assert (await editing.snapshot(actor.id, inverse))["value"] == [str(item.id)]

    run_identity_scenario(scenario)


def test_parallel_editors_last_commit_wins_and_other_fields_survive() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        user = await harness.bootstrap()
        editing = await harness.container.get(FieldEditing)
        writer = await harness.container.get(UserProfileEditor)
        address = FieldAddress("User", user.id, "displayName")
        connections = [uuid4(), uuid4()]
        tokens = [str(uuid4()), str(uuid4())]
        for connection, token in zip(connections, tokens, strict=True):
            await editing.command(user.id, connection, address, token, "begin")
        first = await save(writer, user.id, user, address, tokens[0], "First")
        second = await save(writer, user.id, user, address, tokens[1], "Last")
        assert second.version == first.version + 1
        assert second.values["displayName"] == "Last"
        assert second.values["email"] == user.values["email"]
        with pytest.raises(VersionConflictError):
            await writer.update(
                user.id, user.id, user.version, {"displayName": "Stale API"}
            )
        with pytest.raises(VersionConflictError, match=OCCUPIED):
            await save(writer, user.id, second, address, tokens[1], "Replayed")

    run_identity_scenario(scenario)


def test_rollback_restores_participation_and_connection_cleanup() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        user = await harness.bootstrap()
        editing = await harness.container.get(FieldEditing)
        writer = await harness.container.get(UserProfileEditor)
        uow = await harness.container.get(IUnitOfWork)
        address = FieldAddress("User", user.id, "displayName")
        connection, token = uuid4(), str(uuid4())
        await editing.command(user.id, connection, address, token, "begin")

        async def rolled_back() -> None:
            await save(writer, user.id, user, address, token, "Rolled back")
            message = "force rollback"
            raise RuntimeError(message)

        with pytest.raises(RuntimeError, match="force rollback"):
            await uow.execute(rolled_back)
        assert len(await editing.snapshot(user.id, address)) > 0
        committed = await save(writer, user.id, user, address, token, "Committed")
        assert committed.version == user.version + 1
        await editing.command(user.id, connection, address, str(uuid4()), "begin")
        await editing.maintain(connection, close=True)
        assert (await editing.snapshot(user.id, address))["editors"] == []

    run_identity_scenario(scenario)


def test_priority_and_save_serialize_without_losing_the_committed_value() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        user = await harness.bootstrap()
        editing = await harness.container.get(FieldEditing)
        writer = await harness.container.get(UserProfileEditor)
        address = FieldAddress("User", user.id, "displayName")
        connections, tokens = [uuid4(), uuid4()], [str(uuid4()), str(uuid4())]
        for connection, token in zip(connections, tokens, strict=True):
            await editing.command(user.id, connection, address, token, "begin")
        results = await asyncio.gather(
            editing.command(user.id, connections[0], address, tokens[0], "priority"),
            save(writer, user.id, user, address, tokens[1], "Second"),
            return_exceptions=True,
        )
        assert results[0] is None
        assert isinstance(results[1], (RecordResult, VersionConflictError))
        if isinstance(results[1], VersionConflictError):
            assert str(results[1]) == OCCUPIED
        final = await save(writer, user.id, user, address, tokens[0], "First")
        assert final.values["displayName"] == "First"
        assert final.version == user.version + (
            2 if isinstance(results[1], RecordResult) else 1
        )

    run_identity_scenario(scenario)


def test_watch_and_heartbeat_do_not_broadcast_spurious_presence() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        user = await harness.bootstrap()
        editing = await harness.container.get(FieldEditing)
        repository = await harness.container.get(IFieldEditingRepository)
        uow = await harness.container.get(IUnitOfWork)
        address = FieldAddress("User", user.id, "displayName")
        before = await editing.snapshot(user.id, address)
        assert before["generation"] == 0
        assert before["editors"] == []
        assert "password" not in str(before["record"]).lower()
        connection, token = uuid4(), str(uuid4())
        await editing.command(user.id, connection, address, token, "begin")
        registered = await editing.snapshot(user.id, address)
        await editing.maintain(connection)
        assert (await editing.snapshot(user.id, address))["generation"] == registered[
            "generation"
        ]

        async def expire() -> None:
            from datetime import (  # noqa: PLC0415 - test-local values
                UTC,
                datetime,
                timedelta,
            )

            state = await repository.lock(address)
            state.editors[token].expires = datetime.now(UTC) - timedelta(seconds=1)
            await repository.save(address, state, notify=False)

        await uow.execute(expire)
        with pytest.raises(VersionConflictError, match=OCCUPIED):
            await save(
                await harness.container.get(UserProfileEditor),
                user.id,
                user,
                address,
                token,
                "Expired",
            )
        assert (await editing.snapshot(user.id, address))["editors"] == []

    run_identity_scenario(scenario)


def test_status_uses_coordination_without_bypassing_iam_guards() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        users = await harness.container.get(UserAdministration)
        user = await users.create(
            admin.id,
            email="status@example.com",
            display_name="Status",
            password=password_value(),
        )
        editing = await harness.container.get(FieldEditing)
        address = FieldAddress("User", user.id, "blockedAt")
        tokens = [str(uuid4()), str(uuid4())]
        for token in tokens:
            await editing.command(admin.id, uuid4(), address, token, "begin")
        for token, blocked in zip(tokens, (True, False), strict=True):
            context = EDIT_TOKENS.set({address.key: token})
            try:
                await users.set_blocked(
                    admin.id, user.id, user.version, blocked=blocked
                )
            finally:
                EDIT_TOKENS.reset(context)
        assert (await editing.snapshot(admin.id, address))["value"] is None
        with pytest.raises(IdentityConflictError):
            await users.set_blocked(admin.id, user.id, user.version, blocked=True)

    run_identity_scenario(scenario)
