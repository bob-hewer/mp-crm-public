"""Independent subscriptions and committed-value-before-release ordering."""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.api.field_editing_live import FieldEditingLive
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.models import Permission
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.user_profile_editor import UserProfileEditor
from mp_crm.core.presentation.live_updates import LiveUpdateHub
from mp_crm.orm.live_updates import listen_changes
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.field_editing import FieldAddress
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_field_editing_postgres import save
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_relation_previews_batch_postgres import grant

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_invisible_archived_unknown_field_does_not_disable_siblings() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        user = await (await harness.container.get(UserAdministration)).create(
            admin.id,
            email="batch@example.com",
            display_name="Batch",
            password=password_value(),
        )
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": "WatchBatch",
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text", "required": True},
                        "hidden": {"type": "short_text"},
                        "archived": {"type": "short_text", "archived": True},
                    },
                }
            ],
        )
        writer = await harness.container.get(RecordWriter)
        record = await writer.create(
            "WatchBatch", {"name": "Visible", "hidden": "Secret"}
        )
        await grant(
            harness,
            admin.id,
            user.id,
            (
                Permission("WatchBatch", "read", "all"),
                Permission("WatchBatch", "read", "denied", "hidden"),
            ),
        )
        editing = await harness.container.get(FieldEditing)
        addresses = tuple(
            FieldAddress("WatchBatch", record.id, field)
            for field in ("unknown", "name", "hidden", "archived")
        )
        snapshots = await editing.snapshots(user.id, addresses)
        assert [row["fieldKey"] for row in snapshots] == [
            row.field_key for row in addresses
        ]
        assert snapshots[1]["value"] == "Visible"
        assert "hidden" not in cast(
            "dict[str, object]",
            cast("dict[str, object]", snapshots[1]["record"])["values"],
        )
        for index in (0, 2, 3):
            assert snapshots[index]["unavailable"] is True
            assert "value" not in snapshots[index]
            assert "record" not in snapshots[index]
        with pytest.raises(ValueValidationError):
            await editing.snapshot(user.id, addresses[2])
        login = await harness.container.get(LoginService)
        session = await login.login("batch@example.com", password_value(), "test")
        live = FieldEditingLive(
            editing, await harness.container.get(SessionAccess), session.token
        )
        watched = await live.receive(
            json.dumps(
                {
                    "type": "field.watch",
                    "requestId": str(uuid4()),
                    "addresses": [
                        {
                            "objectKey": row.object_key,
                            "recordId": str(row.record_id),
                            "fieldKey": row.field_key,
                        }
                        for row in addresses
                    ],
                }
            )
        )
        assert "error" not in watched
        presence = cast("list[dict[str, object]]", watched["fields"])
        assert all("record" not in row and "value" not in row for row in presence)
        update = await live.project(
            {"type": "records.changed", "records": {"WatchBatch": [str(record.id)]}}
        )
        projected = cast("list[dict[str, object]]", update["fields"])
        assert [row["fieldKey"] for row in projected] == ["name"]
        assert projected[0]["value"] == "Visible"
        # Dedicated own-profile access does not become generic User-table access.
        own = await editing.snapshot(
            user.id, FieldAddress("User", user.id, "displayName")
        )
        assert own["value"] == "Batch"
        await live.close()

    run_identity_scenario(scenario)


def test_saved_editor_release_follows_value_and_rollback_noop_are_clean() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        user = await harness.bootstrap()
        editing = await harness.container.get(FieldEditing)
        writer = await harness.container.get(UserProfileEditor)
        uow = await harness.container.get(IUnitOfWork)
        address = FieldAddress("User", user.id, "displayName")
        hub = LiveUpdateHub()
        subscription = hub.subscribe()
        listener = asyncio.create_task(
            listen_changes(harness.settings.database_url.get_secret_value(), hub)
        )
        connection = uuid4()

        async def begin() -> str:
            token = str(uuid4())
            await editing.command(user.id, connection, address, token, "begin")
            assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                "type"
            ] == "fields.changed"
            return token

        try:
            await asyncio.wait_for(subscription.queue.get(), 5)
            token = await begin()
            committed = await save(writer, user.id, user, address, token, "Changed")
            assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                "type"
            ] == "records.changed"
            assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                "type"
            ] == "fields.changed"
            assert subscription.queue.empty()
            token = await begin()

            async def rollback() -> None:
                await save(writer, user.id, committed, address, token, "Discarded")
                message = "rollback field save"
                raise RuntimeError(message)

            with pytest.raises(RuntimeError, match="rollback field save"):
                await uow.execute(rollback)
            await asyncio.sleep(0.05)
            assert subscription.queue.empty()
            unchanged = await save(
                writer, user.id, committed, address, token, "Changed"
            )
            assert unchanged.version == committed.version
            assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                "type"
            ] == "fields.changed"
            await asyncio.sleep(0.05)
            assert subscription.queue.empty()
            assert (await editing.snapshot(user.id, address))["editors"] == []
        finally:
            listener.cancel()
            await asyncio.gather(listener, return_exceptions=True)

    run_identity_scenario(scenario)
