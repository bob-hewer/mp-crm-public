"""Upgrade the pre-2.2 endpoint format atomically, preserving records and edges."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import delete, select, update

from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.resource_validation import (
    translations as validate_translations,
)
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.deployment import storage_contract
from mp_crm.orm.presentation.tables import layouts
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.definitions import parse_definition
from mp_crm.records.polymorphic_inverses import retire_polymorphic_inverses
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.schema_plan import identity_digest, source_digest
from mp_crm.records.storage import (
    fields_table,
    identity_table,
    objects_table,
    publication_table,
)
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_polymorphic_inverse_upgrade import document, documents

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncConnection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def _bundle(
    service: ConfigurationAdministration, actor: UUID
) -> dict[str, object]:
    return cast("dict[str, object]", (await service.export(actor))["bundle"])


async def _publish(
    service: ConfigurationAdministration, actor: UUID, bundle: dict[str, object]
) -> None:
    preview = await service.preview(actor, bundle)
    await service.publish(
        actor,
        bundle,
        expected_revision=str(preview["baseRevision"]),
        expected_source_digest=str(preview["sourceDigest"]),
    )


async def _legacy_endpoints(connection: AsyncConnection, registry: Registry) -> None:
    """Restore the exact old metadata shape; relation tables/rows stay untouched."""
    definitions = await registry.all(connection)
    fields: dict[str, set[str]] = {}
    sources = {item.key: json.loads(item.snapshot) for item in definitions}
    for source in sources.values():
        for relation in source.get("relations", {}).values():
            for target, endpoint in relation.pop("targetEndpoints", {}).items():
                fields.setdefault(target, set()).add(endpoint["field"])
    for definition in definitions:
        raw = sources[definition.key]
        for key in fields.get(definition.key, ()):
            raw["fields"].pop(key)
        await connection.execute(
            update(objects_table)
            .where(objects_table.c.id == definition.id)
            .values(snapshot=parse_definition(raw).snapshot)
        )
        if definition.key in fields:
            await connection.execute(
                delete(fields_table).where(
                    fields_table.c.object_id == definition.id,
                    fields_table.c.key.in_(fields[definition.key]),
                )
            )
    raw_translations = await connection.scalar(select(resources.c.translations_json))
    translations = json.loads(raw_translations or "{}")
    for locale in translations.values():
        for key, names in fields.items():
            entity = locale["entities"].get(key, {})
            for name in names:
                entity.get("fields", {}).pop(name, None)
    await connection.execute(
        update(resources).values(translations_json=json.dumps(translations))
    )
    registry.invalidate(connection)
    legacy = await registry.all(connection)
    await connection.execute(
        update(publication_table).values(
            source_revision=source_digest(legacy),
            identity_revision=identity_digest(legacy),
        )
    )


def test_legacy_upgrade_preserves_owner_state_and_is_idempotent() -> None:  # noqa: PLR0915 - one complete deployment acceptance scenario.
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        registry = await harness.container.get(Registry)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, list(documents()))
        writer = await harness.container.get(RecordWriter)
        source = await writer.create("ServiceItem", {"name": "Existing service"})
        order = await writer.create("Order", {"name": "Existing order"})
        project = await writer.create("Project", {"name": "Unrelated project"})
        async with harness.database.engine.begin() as connection:
            relation = RelationGraph(await registry.all(connection)).get(
                "ServiceItem", "context"
            )
            table = relation_table(relation)
            await connection.execute(
                table.insert().values(
                    source_id=source.id,
                    target_id=order.id,
                    target_object_id=relation.target("Order").id,
                )
            )
            await _legacy_endpoints(connection, registry)
            original = tuple(await registry.all(connection))
            old_fields = {
                (item.key, field.key): field.id
                for item in original
                for field in item.fields
            }
            edge_rows = (await connection.execute(select(table))).all()
            records = (await connection.execute(select(identity_table))).all()
            saved_layouts = (await connection.execute(select(layouts))).all()
            storage = await connection.run_sync(storage_contract)
        schema = await migrator(harness)
        plan = await schema.plan("2.2.0")
        assert {"ServiceItem", "Order", "Project"} <= set(plan.factory.changed_objects)
        async with harness.database.engine.connect() as connection:
            assert tuple(await registry.all(connection)) == original
        assert await schema.migrate("2.2.0")
        async with harness.database.engine.connect() as connection:
            upgraded = tuple(await registry.all(connection))
            graph = RelationGraph(upgraded)
            relation_after = graph.get("ServiceItem", "context")
            assert relation_after.id == relation.id
            assert graph.endpoint("Order", "serviceItems").id == relation.id
            assert graph.endpoint("Project", "serviceItems").id == relation.id
            assert {
                (item.key, field.key): field.id
                for item in upgraded
                for field in item.fields
                if (item.key, field.key) in old_fields
            } == old_fields
            assert (await connection.execute(select(table))).all() == edge_rows
            assert (await connection.execute(select(identity_table))).all() == records
            assert (await connection.execute(select(layouts))).all() == saved_layouts
            after_storage = await connection.run_sync(storage_contract)
            assert {key: after_storage[key] for key in storage} == storage
            metadata = (await connection.execute(select(objects_table))).all()
            labels = json.loads(
                await connection.scalar(select(resources.c.translations_json)) or "{}"
            )
            assert (
                labels["ru"]["entities"]["Order"]["fields"]["serviceItems"]
                == "Service Items"
            )
        assert not await schema.migrate("2.2.0")
        async with harness.database.engine.connect() as connection:
            assert (await connection.execute(select(objects_table))).all() == metadata
        verifier = await harness.container.get(CredentialVerifier)
        verified = await verifier.verify("admin@example.com", password_value())
        assert verified is not None
        assert verified.id == admin.id
        assert project.id != order.id

    run_identity_scenario(scenario, timeout=60)


def test_future_and_protected_targets_use_normal_publication() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        bundle = await _bundle(service, admin.id)
        source = document("LinkItem", references={"type": "relation_many"})
        source["relations"] = {
            "references": {
                "kind": "polymorphic_to_many",
                "sourceField": "references",
                "allowedTargets": ["Group", "Role", "User", "Contact"],
            }
        }
        cast("list[object]", bundle["entities"]).append(source)
        await _publish(service, admin.id, bundle)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            graph = RelationGraph(await registry.all(connection))
            for key in ("Group", "Role", "User", "Contact"):
                assert graph.endpoint(key, "linkItems").source.key == "LinkItem"
            assert graph.get("Task", "contexts").spec.inverse_field("LinkItem") is None
        bundle = await _bundle(service, admin.id)
        cast("list[object]", bundle["entities"]).append(document("LaterProject"))
        await _publish(service, admin.id, bundle)
        async with harness.database.engine.connect() as connection:
            graph = RelationGraph(await registry.all(connection))
            assert (
                graph.get("Task", "contexts").spec.inverse_field("LaterProject") is None
            )

    run_identity_scenario(scenario, timeout=60)


def test_factory_inverse_retirement_preserves_edges_and_cleans_labels() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        registry = await harness.container.get(Registry)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, list(documents()))
        writer = await harness.container.get(RecordWriter)
        source = await writer.create("ServiceItem", {"name": "Existing service"})
        order = await writer.create("Order", {"name": "Existing order"})
        async with harness.database.engine.begin() as connection:
            before = tuple(await registry.all(connection))
            relation = RelationGraph(before).get("ServiceItem", "context")
            table = relation_table(relation)
            await connection.execute(
                table.insert().values(
                    source_id=source.id,
                    target_id=order.id,
                    target_object_id=relation.target("Order").id,
                )
            )
            edges = (await connection.execute(select(table))).all()
            saved_layouts = (await connection.execute(select(layouts))).all()
            labels = json.loads(
                await connection.scalar(select(resources.c.translations_json)) or "{}"
            )
            assert labels["en"]["entities"]["Order"]["fields"]["serviceItems"]
            assert labels["ru"]["entities"]["Project"]["fields"]["serviceItems"]
            labels["ru"]["entities"]["Order"]["fields"]["name"] = "Мой заказ"
            await connection.execute(
                update(resources).values(translations_json=json.dumps(labels))
            )
            old_source = relation.source
            raw = json.loads(old_source.snapshot)
            raw["relations"]["context"]["inverseGeneration"] = "none"
            candidate = replace(
                parse_definition(raw), id=old_source.id, fields=old_source.fields
            )
            retired, certificate = retire_polymorphic_inverses(
                tuple(
                    candidate if item.key == candidate.key else item for item in before
                ),
                {item.key: item for item in before},
            )
            assert certificate == frozenset(
                relation.target(key).field("serviceItems").id
                for key in ("Order", "Project")
            )
            old_by_key = {item.key: item for item in before}
            changes = {
                item.key: item
                for item in retired
                if item.snapshot != old_by_key[item.key].snapshot
            }
            await applier._apply_factory_changes(  # pyright: ignore[reportPrivateUsage]  # noqa: SLF001
                connection,
                before,
                changes,
                [],
                retired_inverse_fields=certificate,
            )
        async with harness.database.engine.connect() as connection:
            current = tuple(await registry.all(connection))
            updated = RelationGraph(current).get("ServiceItem", "context")
            assert updated.id == relation.id
            assert updated.spec.target_endpoints == ()
            assert (await connection.execute(select(table))).all() == edges
            assert (await connection.execute(select(layouts))).all() == saved_layouts
            for locale in labels.values():
                for key in ("Order", "Project"):
                    locale["entities"][key]["fields"].pop("serviceItems")
            after = json.loads(
                await connection.scalar(select(resources.c.translations_json)) or "{}"
            )
            assert after == labels
            validate_translations(
                after,
                {item.key: {field.key for field in item.fields} for item in current},
            )

    run_identity_scenario(scenario, timeout=60)
