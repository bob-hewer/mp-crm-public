"""Upgrade normalizes contacts without sacrificing old records or strict edits."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, cast
from uuid import UUID

import pytest
from sqlalchemy import delete, select

from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_values import AuthorizedRelationValues
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.orm.contact_field_upgrade import contact_issues, contact_upgrade_marker
from mp_crm.presentation.analytics_queries import AnalyticsQueries
from mp_crm.presentation.preference_service import UserPreferences
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.contact_migration_tasks import ContactMigrationTasks
from tests.presentation_support import apply
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition, RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def legacy_contact() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "LegacyContact",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "email": {
                "type": "short_text",
                "rules": {
                    "required": [
                        {"field": "name", "op": "eq", "value": "Still preserved"}
                    ]
                },
            },
            "phoneNumber": {"type": "short_text"},
            "emails": {"type": "long_text"},
            "phones": {"type": "string_array"},
            "telephone": {"type": "short_text"},
        },
    }


async def _assert_administrator_report(
    harness: IdentityHarness,
    admin_id: UUID,
    record_id: UUID,
    definition: ObjectDefinition,
) -> None:
    preferences = await harness.container.get(UserPreferences)
    preferred = await preferences.get(admin_id)
    await preferences.replace(admin_id, preferred.version, {"language": "en"})
    reporter = await harness.container.get(ContactMigrationTasks)
    await reporter.finish()
    assert (await reporter.once()).status == "idle"
    async with harness.database.engine.connect() as connection:
        issue_rows = (
            await connection.execute(
                select(contact_issues).where(contact_issues.c.record_id == record_id)
            )
        ).all()
    assert {row.field_id for row in issue_rows} == {
        definition.field(key).id for key in ("email", "phoneNumber", "emails", "phones")
    }
    task_ids = {row.task_id for row in issue_rows}
    assert len(task_ids) == 1
    task_id = next(iter(task_ids))
    assert isinstance(task_id, UUID)
    task = await (await harness.container.get(RecordReader)).get("Task", task_id)
    assert task.values["name"] == "Review email and phone values after the upgrade"
    assert "invalid format" in str(task.values["description"])
    assert str(record_id) in str(task.values["description"])
    assert "phoneNumber" in str(task.values["description"])
    relations = await harness.container.get(AuthorizedRelationValues)
    uow = await harness.container.get(IUnitOfWork)
    assert await uow.execute(
        lambda: relations.field_value(admin_id, "Task", task_id, "assignee"),
        read=True,
    ) == str(admin_id)


async def _assert_preserved_values_are_queryable(
    harness: IdentityHarness, admin_id: UUID, bad_id: UUID
) -> None:
    queries = await harness.container.get(AuthorizedRecordQueries)
    for field, value in (("email", "bad email"), ("phones", ["bad", "+442079460018"])):
        result = await queries.page(
            admin_id,
            "LegacyContact",
            RecordQuery(
                filters=[{"field": field, "op": "eq", "value": value}],
                sort_field="email",
            ),
        )
        assert tuple(row.id for row in result.items) == (bad_id,)
    analytics = await harness.container.get(AnalyticsQueries)
    minimum = await analytics.aggregate(
        admin_id, "LegacyContact", "min", "email", None, []
    )
    assert cast("list[dict[str, object]]", minimum["items"])[0]["value"] == "bad email"
    grouped = await analytics.aggregate(
        admin_id, "LegacyContact", "count", None, "phoneNumber", []
    )
    assert {
        item["group"] for item in cast("list[dict[str, object]]", grouped["items"])
    } == {"call tomorrow", "+79876543210"}


def test_upgrade_preserves_values_and_validates_explicit_field_edits() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, legacy_contact())
        writer = await harness.container.get(RecordWriter)
        valid = await writer.create(
            "LegacyContact",
            {
                "name": "Good",
                "phoneNumber": "+7 (987) 654-32-10",
                "email": "hello@EXAMPLE.COM",
                "emails": "a@example.com; b@example.com",
                "phones": ["+1 (202) 555-0123"],
            },
            actor_id=admin.id,
        )
        invalid = await writer.create(
            "LegacyContact",
            {
                "name": "Fix later",
                "email": "bad email",
                "phoneNumber": "call tomorrow",
                "emails": "not an email",
                "phones": ["bad", "+442079460018"],
            },
            actor_id=admin.id,
        )
        schema = await migrator(harness)
        # Harness is installed from current sources. Remove only the upgrade's
        # completion receipt to model a pre-upgrade database with legacy fields.
        async with harness.database.engine.begin() as connection:
            await connection.execute(delete(contact_upgrade_marker))
        await schema.migrate("99.0.0")
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, "LegacyContact")
        assert definition.field("email").type == "email"
        assert definition.field("phoneNumber").type == "phone"
        assert definition.field("emails").type == "multi_email"
        assert definition.field("phones").type == "multi_phone"
        assert definition.field("telephone").type == "short_text"
        reader = await harness.container.get(RecordReader)
        current = await reader.get("LegacyContact", valid.id)
        assert current.values["email"] == "hello@example.com"
        assert current.values["phoneNumber"] == "+79876543210"
        assert current.values["emails"] == ("a@example.com", "b@example.com")
        assert current.values["phones"] == ("+12025550123",)
        bad = await reader.get("LegacyContact", invalid.id)
        assert bad.values["email"] == "bad email"
        assert bad.values["phoneNumber"] == "call tomorrow"
        assert bad.values["emails"] == ("not an email",)
        assert bad.values["phones"] == ("bad", "+442079460018")
        await _assert_preserved_values_are_queryable(harness, admin.id, bad.id)
        await _assert_administrator_report(harness, admin.id, bad.id, definition)
        renamed = await writer.update(
            "LegacyContact",
            bad.id,
            bad.version,
            {"name": "Still preserved"},
            actor_id=admin.id,
        )
        assert renamed.values["email"] == "bad email"
        with pytest.raises(ValueValidationError):
            await writer.update(
                "LegacyContact",
                bad.id,
                renamed.version,
                {"email": "bad email"},
                actor_id=admin.id,
            )
        corrected = await writer.update(
            "LegacyContact",
            bad.id,
            renamed.version,
            {"email": "fixed@example.com"},
            actor_id=admin.id,
        )
        assert corrected.values["phoneNumber"] == "call tomorrow"
        with pytest.raises(ValueValidationError):
            await writer.update(
                "LegacyContact",
                bad.id,
                corrected.version,
                {"email": "bad email"},
                actor_id=admin.id,
            )
        assert not await schema.migrate("99.0.0")
        assert (await reader.get("LegacyContact", bad.id)).values[
            "email"
        ] == "fixed@example.com"
        async with harness.database.engine.connect() as connection:
            states = (
                await connection.execute(
                    select(contact_issues.c.field_id, contact_issues.c.resolved).where(
                        contact_issues.c.record_id == bad.id
                    )
                )
            ).all()
        resolved = {row.field_id: row.resolved for row in states}
        assert resolved[definition.field("email").id] is True
        assert resolved[definition.field("phoneNumber").id] is False
        verified = await (await harness.container.get(CredentialVerifier)).verify(
            "admin@example.com", password_value()
        )
        assert verified is not None
        assert verified.id == admin.id

    run_identity_scenario(scenario, timeout=90)


def test_upgrade_keeps_stored_lookup_values_and_future_publications_usable() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        project_fields = cast("dict[str, object]", documents[0]["fields"])
        project_fields["email"] = {"type": "short_text"}
        project_fields["relatedEmails"] = {
            "type": "lookup",
            "config": {"calculation": {"path": "items.projectEmail"}},
        }
        item_fields = cast("dict[str, object]", documents[1]["fields"])
        item_fields["projectEmail"] = {
            "type": "lookup",
            "config": {"calculation": {"path": "project.email"}},
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        bad = await writer.create("CalcProject", {"name": "Old", "email": "bad email"})
        good = await writer.create(
            "CalcProject", {"name": "Good", "email": "A@EXAMPLE.COM"}
        )
        linked: list[RecordResult] = []
        for project in (bad, good):
            item = await writer.create("CalcItem", {"name": project.values["name"]})
            linked.append(await set_test_project(harness, admin.id, item, project))
        async with harness.database.engine.begin() as connection:
            await connection.execute(delete(contact_upgrade_marker))
        await (await migrator(harness)).migrate("99.0.0")
        # Deployment starts a fresh runtime after native column type changes.
        # Reusing the test's pre-upgrade psycopg prepared statements is not a
        # supported live-application migration.
        await harness.database.engine.dispose()
        reader = await harness.container.get(RecordReader)
        assert (await reader.get("CalcItem", linked[0].id)).values[
            "projectEmail"
        ] == "bad email"
        assert (await reader.get("CalcItem", linked[1].id)).values[
            "projectEmail"
        ] == "A@example.com"
        assert (await reader.get("CalcProject", bad.id)).values["relatedEmails"] == (
            "bad email",
        )
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, "CalcItem")
        assert definition.field("projectEmail").value_type == "email"
        # A second native publication checks the registered physical column type.
        await apply_test_definitions(
            harness, [cast("dict[str, object]", json.loads(definition.snapshot))]
        )
        bad = await reader.get("CalcProject", bad.id)
        await writer.update("CalcProject", bad.id, bad.version, {"name": "Unrelated"})
        bad = await reader.get("CalcProject", bad.id)
        await writer.update(
            "CalcProject", bad.id, bad.version, {"email": "fixed@example.com"}
        )
        assert (await reader.get("CalcItem", linked[0].id)).values[
            "projectEmail"
        ] == "fixed@example.com"
        assert (await reader.get("CalcProject", bad.id)).values["relatedEmails"] == (
            "fixed@example.com",
        )

    run_identity_scenario(scenario, timeout=90)


def test_normalization_collision_keeps_original_and_unique_index() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        source = legacy_contact()
        source["indexes"] = [
            {"key": "emailUnique", "fields": ["email"], "unique": True}
        ]
        await apply(harness, source)
        writer = await harness.container.get(RecordWriter)
        first = await writer.create(
            "LegacyContact",
            {"name": "One", "email": "a@EXAMPLE.COM"},
            actor_id=admin.id,
        )
        second = await writer.create(
            "LegacyContact",
            {"name": "Two", "email": "a@example.com"},
            actor_id=admin.id,
        )
        async with harness.database.engine.begin() as connection:
            await connection.execute(delete(contact_upgrade_marker))
        await (await migrator(harness)).migrate("99.0.0")
        reader = await harness.container.get(RecordReader)
        assert (await reader.get("LegacyContact", first.id)).values[
            "email"
        ] == "a@EXAMPLE.COM"
        assert (await reader.get("LegacyContact", second.id)).values[
            "email"
        ] == "a@example.com"
        async with harness.database.engine.connect() as connection:
            issue = (
                await connection.execute(
                    select(contact_issues).where(contact_issues.c.record_id == first.id)
                )
            ).one()
        assert issue.reason == "duplicate_after_normalization"
        renamed = await writer.update(
            "LegacyContact",
            first.id,
            (await reader.get("LegacyContact", first.id)).version,
            {"name": "Still unique"},
            actor_id=admin.id,
        )
        assert renamed.values["email"] == "a@EXAMPLE.COM"

    run_identity_scenario(scenario, timeout=90)
