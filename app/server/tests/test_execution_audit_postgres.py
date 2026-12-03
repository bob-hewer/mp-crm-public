"""Audit/events atomicity and publication acceptance in disposable schemas."""

from __future__ import annotations

import json
from contextlib import suppress
from dataclasses import replace
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.exc import DBAPIError

from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.contracts import IUnitOfWork, NestedOperationFailedError
from mp_crm.core.execution.context import execution_context
from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.core.execution.models import HandlerKey
from mp_crm.core.execution.subscriptions import Subscription, SubscriptionRegistry
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.execution.journal import TransactionJournal
from mp_crm.orm.execution.schema import ExecutionSchema
from mp_crm.orm.execution.tables import (
    SCHEMA_REVISION,
    audit,
    events,
    jobs,
    marker,
    receipts,
)
from mp_crm.orm.execution.unit_of_work import ExecutionUnitOfWork
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.reader import RecordReader
from mp_crm.records.schema import SchemaApplier
from tests.execution_support import (
    OBJECT,
    ExpectedRollbackError,
    context,
    document,
    history,
    setup,
)
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.value_assertions import array_value, nested_value

EXPECTED_CALCULATED_VALUE = 8
SUBSCRIPTION_VERSION = 2
SUBSCRIBER_HANDLER_VERSION = 3


if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_execution_installation_is_idempotent_and_rejects_wrong_revision() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with harness.database.engine.begin() as connection:
            assert await ExecutionSchema.install(connection) is False

        async def install_unknown_revision() -> None:
            async with harness.database.engine.begin() as connection:
                await connection.execute(update(marker).values(revision=999))
                await ExecutionSchema.install(connection)

        with pytest.raises(ExecutionSchemaError):
            await install_unknown_revision()
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(marker.c.revision)) == SCHEMA_REVISION

    run_identity_scenario(scenario)


def test_record_audit_contains_canonical_final_values_including_calculation_once() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness, calculations=True)
        commands = await harness.container.get(AuthorizedRecordCommands)
        ctx = context(admin.id)
        with execution_context(ctx):
            updated = await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(item.version, item.model_revision, {"quantity": 4}),
            )
        entries = await history(harness, item.id)
        assert [entry["type"] for entry in entries] == [
            "record.create",
            "record.update",
        ]
        last = entries[-1]
        assert nested_value(last, "context", "effectiveUserId") == str(admin.id)
        assert nested_value(last, "context", "correlationId") == str(ctx.correlation_id)
        assert nested_value(last, "details", "before", "values", "quantity") == 1
        assert (
            nested_value(last, "details", "after", "values", "doubled")
            == EXPECTED_CALCULATED_VALUE
        )
        assert nested_value(last, "details", "after", "version") == updated.version
        assert set(array_value(nested_value(last, "details", "changedFields"))) == {
            "quantity",
            "doubled",
            "updatedAt",
        }
        async with harness.database.engine.connect() as connection:
            rows = (
                (
                    await connection.execute(
                        select(events.c.payload_json).where(
                            events.c.record_id == item.id
                        )
                    )
                )
                .scalars()
                .all()
            )
        assert len(rows) == len(entries)
        assert all("values" not in json.loads(row) for row in rows)

    run_identity_scenario(scenario)


def test_noop_does_not_create_audit_or_domain_event() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        before = await history(harness, item.id)
        commands = await harness.container.get(AuthorizedRecordCommands)
        unchanged = await commands.update(
            admin.id,
            OBJECT,
            item.id,
            RecordPatch(item.version, item.model_revision, {"name": "Initial"}),
        )
        assert unchanged.version == item.version
        assert await history(harness, item.id) == before

    run_identity_scenario(scenario)


def test_outer_rollback_removes_record_change_audit_and_event_together() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        uow = await harness.container.get(IUnitOfWork)
        before = await history(harness, item.id)

        async def operation() -> None:
            await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(
                    item.version, item.model_revision, {"name": "Must roll back"}
                ),
            )
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await uow.execute(operation)
        reader = await harness.container.get(RecordReader)
        assert (await reader.get(OBJECT, item.id)).values["name"] == "Initial"
        assert await history(harness, item.id) == before

    run_identity_scenario(scenario)


def test_caught_nested_failure_still_discards_audit_and_records() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        uow = await harness.container.get(IUnitOfWork)
        commands = await harness.container.get(AuthorizedRecordCommands)

        async def nested() -> None:
            await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(item.version, item.model_revision, {"name": "Discard"}),
            )
            raise ExpectedRollbackError

        async def outer() -> None:
            with suppress(ExpectedRollbackError):
                await uow.execute(nested)

        with pytest.raises(NestedOperationFailedError):
            await uow.execute(outer)
        assert len(await history(harness, item.id)) == 1
        reader = await harness.container.get(RecordReader)
        assert (await reader.get(OBJECT, item.id)).values["name"] == "Initial"

    run_identity_scenario(scenario)


def test_audit_and_events_reject_update_delete_and_truncate() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, item = await setup(harness)
        before = await history(harness, item.id)
        truncate_statements = {
            audit.name: text('TRUNCATE TABLE "mp_audit_entry" CASCADE'),
            events.name: text('TRUNCATE TABLE "mp_domain_event" CASCADE'),
        }
        for table in (audit, events):
            for statement in (
                update(table).values(object_key="forbidden"),
                delete(table),
                truncate_statements[table.name],
            ):
                with pytest.raises(DBAPIError):
                    async with harness.database.engine.begin() as connection:
                        await connection.execute(statement)
        assert await history(harness, item.id) == before

    run_identity_scenario(scenario)


def test_static_subscription_fanout_is_transactional_and_versioned() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        subscriptions = SubscriptionRegistry(
            (
                Subscription(
                    "notify-change",
                    2,
                    "record.update",
                    HandlerKey("test.event", 3),
                    OBJECT,
                ),
            )
        )
        journal = TransactionJournal(raw, subscriptions)
        scope = ExecutionUnitOfWork(raw, journal)
        commands = await harness.container.get(AuthorizedRecordCommands)
        with execution_context(context(admin.id)):
            await scope.execute(
                lambda: commands.update(
                    admin.id,
                    OBJECT,
                    item.id,
                    RecordPatch(
                        item.version, item.model_revision, {"name": "Delivered"}
                    ),
                )
            )
        async with harness.database.engine.connect() as connection:
            delivery = (await connection.execute(select(receipts))).mappings().one()
            job = (
                (
                    await connection.execute(
                        select(jobs).where(jobs.c.id == delivery["job_id"])
                    )
                )
                .mappings()
                .one()
            )
            event = (
                (
                    await connection.execute(
                        select(events).where(events.c.id == delivery["event_id"])
                    )
                )
                .mappings()
                .one()
            )
        assert delivery["subscription_version"] == SUBSCRIPTION_VERSION
        assert job["handler"] == "test.event"
        assert job["handler_version"] == SUBSCRIBER_HANDLER_VERSION
        assert json.loads(job["context_json"])["causationId"] == str(event["id"])
        assert json.loads(job["context_json"])["depth"] == 1
        assert json.loads(job["payload_json"])["recordId"] == str(item.id)
        assert job["status"] == "queued"

    run_identity_scenario(scenario)


def test_suppression_keeps_event_without_creating_delivery() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        subscriptions = SubscriptionRegistry(
            (
                Subscription(
                    "on-update", 1, "record.update", HandlerKey("test.event", 1)
                ),
            )
        )
        scope = ExecutionUnitOfWork(
            raw,
            TransactionJournal(raw, subscriptions),
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        with execution_context(replace(context(admin.id), suppress_automation=True)):
            await scope.execute(
                lambda: commands.update(
                    admin.id,
                    OBJECT,
                    item.id,
                    RecordPatch(
                        item.version, item.model_revision, {"name": "Suppressed"}
                    ),
                )
            )
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(func.count()).select_from(receipts)) == 0
            )
            reason = await connection.scalar(
                select(events.c.suppression_reason).where(
                    events.c.record_id == item.id,
                    events.c.event_type == "record.update",
                )
            )
        assert reason == "explicit"
        assert len(await history(harness, item.id)) == SUBSCRIPTION_VERSION

    run_identity_scenario(scenario)


def test_fanout_failure_rolls_back_source_and_partially_inserted_journal() -> None:
    class BrokenSubscriptions(SubscriptionRegistry):
        def matching(
            self, event_type: str, object_key: str
        ) -> tuple[Subscription, ...]:
            del event_type, object_key
            raise ExpectedRollbackError

    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        scope = ExecutionUnitOfWork(
            raw,
            TransactionJournal(raw, BrokenSubscriptions()),
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        with execution_context(context(admin.id)), pytest.raises(ExpectedRollbackError):
            await scope.execute(
                lambda: commands.update(
                    admin.id,
                    OBJECT,
                    item.id,
                    RecordPatch(item.version, item.model_revision, {"name": "Discard"}),
                )
            )
        assert len(await history(harness, item.id)) == 1
        assert (
            await (await harness.container.get(RecordReader)).get(OBJECT, item.id)
        ).values["name"] == "Initial"

    run_identity_scenario(scenario)


def test_schema_reapply_is_noop_and_new_definition_produces_one_summary() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await setup(harness)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.connect() as connection:
            before = await connection.scalar(
                select(func.count())
                .select_from(audit)
                .where(audit.c.event_type == "schema.publish")
            )
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document())])
        async with harness.database.engine.connect() as connection:
            after = await connection.scalar(
                select(func.count())
                .select_from(audit)
                .where(audit.c.event_type == "schema.publish")
            )
        assert before == after
        another = document() | {"key": "ExecutionSecond"}
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(another)])
        async with harness.database.engine.connect() as connection:
            count = await connection.scalar(
                select(func.count())
                .select_from(audit)
                .where(audit.c.event_type == "schema.publish")
            )
        assert after is not None
        assert count == after + 1

    run_identity_scenario(scenario)


def test_credential_and_session_audit_never_contains_password_or_tokens() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        administration = await harness.container.get(UserAdministration)
        member = await administration.create(
            admin.id,
            email="member@example.com",
            display_name="Member",
            password=password_value(),
        )
        grant = await (await harness.container.get(LoginService)).login(
            "member@example.com", password_value(), "test"
        )
        async with harness.database.engine.connect() as connection:
            details = "\n".join(
                (await connection.execute(select(audit.c.details_json))).scalars()
            )
            payloads = "\n".join(
                (await connection.execute(select(events.c.payload_json))).scalars()
            )
        for forbidden in (
            password_value(),
            grant.token,
            grant.csrf_token,
            "$argon2id$",
        ):
            assert forbidden not in details
            assert forbidden not in payloads
        assert any(
            entry["type"] == "identity.credential_created"
            for entry in await history(harness, member.id)
        )

    run_identity_scenario(scenario)
