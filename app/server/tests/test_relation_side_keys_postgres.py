"""Inverse descriptions publish and restore without duplicating stored relations."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import TYPE_CHECKING, cast
from unittest.mock import patch

import pytest
from sqlalchemy import select

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.cache.shared import SharedCache
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.orm.relations.tables import relation_query_table, relation_table_name
from mp_crm.records.errors import DefinitionError
from mp_crm.records.prepared_codec import encode_prepared, prepared_key
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.relations.graph import RelationGraph
from tests.test_identity_postgres import run_identity_scenario
from tests.test_relation_side_keys import (
    RELATION,
    SOURCE,
    SOURCE_FIELD,
    TARGET,
    TARGET_FIELD,
    mapping,
    relation_documents,
)
from tests.test_shared_cache import MemoryBackend

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.relations.models import RelationDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def publish(
    service: ConfigurationAdministration, actor_id: UUID, bundle: dict[str, object]
) -> dict[str, object]:
    plan = await service.preview(actor_id, bundle)
    return await service.publish(
        actor_id,
        bundle,
        expected_revision=str(plan["baseRevision"]),
        expected_source_digest=str(plan["sourceDigest"]),
    )


async def assert_published_relation(
    harness: IdentityHarness,
    original: RelationDefinition,
    alias: str | None,
    edges: tuple[tuple[UUID, UUID], ...],
) -> None:
    async with harness.database.engine.connect() as connection:
        graph = RelationGraph(await Registry().all(connection))
        applied = graph.get(SOURCE, RELATION)
        assert applied.id == original.id
        assert relation_table_name(applied) == relation_table_name(original)
        assert applied.spec.target_key == alias
        assert graph.endpoint(TARGET, TARGET_FIELD) is applied
        assert {item.key: item.id for item in applied.source.fields} == {
            item.key: item.id for item in original.source.fields
        }
        table = relation_query_table(applied)
        assert tuple((await connection.execute(select(table))).all()) == edges


def test_inverse_key_publication_preserves_edges_and_canonical_routes() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        bundle = mapping((await service.export(admin.id))["bundle"])
        documents = relation_documents()
        mapping(mapping(documents[0]["relations"])[RELATION]).pop("targetKey")
        cast("list[object]", bundle["entities"]).extend(documents)
        await publish(service, admin.id, bundle)

        metadata = await harness.container.get(AuthorizedMetadata)
        commands = await harness.container.get(AuthorizedRecordCommands)
        reader = await harness.container.get(RecordReader)
        model_revision = str((await metadata.get(admin.id, TARGET))["modelRevision"])
        contact = await commands.create(
            admin.id, TARGET, RecordCreate(model_revision, {"name": "Contact"})
        )
        order = await commands.create(
            admin.id,
            SOURCE,
            RecordCreate(
                model_revision,
                {"name": "Order", SOURCE_FIELD: str(contact.id)},
            ),
        )
        contact = await reader.get(TARGET, contact.id)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            original = RelationGraph(await registry.all(connection)).get(
                SOURCE, RELATION
            )

        for alias in ("orders", "customerOrders", None):
            bundle = mapping((await service.export(admin.id))["bundle"])
            source = next(
                item
                for item in cast("list[dict[str, object]]", bundle["entities"])
                if item["key"] == SOURCE
            )
            declaration = mapping(mapping(source["relations"])[RELATION])
            if alias is None:
                declaration.pop("targetKey")
            else:
                declaration["targetKey"] = alias
            if alias != "orders":
                with pytest.raises(DefinitionError, match="applied relation"):
                    await publish(service, admin.id, bundle)
            else:
                assert (await publish(service, admin.id, bundle))["changed"] is True
            exported = mapping((await service.export(admin.id))["bundle"])
            entities = {
                item["key"]: item
                for item in cast("list[dict[str, object]]", exported["entities"])
            }
            saved = mapping(mapping(entities[SOURCE]["relations"])[RELATION])
            assert saved.get("targetKey") == "orders"
            assert {"orders", "customerOrders"}.isdisjoint(
                mapping(entities[TARGET].get("relations", {}))
            )
            assert (await publish(service, admin.id, exported))["changed"] is False
            await assert_published_relation(
                harness, original, "orders", ((order.id, contact.id),)
            )
            assert (await reader.get(SOURCE, order.id)).version == order.version
            assert (await reader.get(TARGET, contact.id)).version == contact.version

        projected = await metadata.get(admin.id, TARGET)
        inverse = next(
            item
            for item in cast("list[dict[str, object]]", projected["relations"])
            if item["field"] == TARGET_FIELD
        )
        assert inverse["sourceObject"] == SOURCE
        assert inverse["key"] == RELATION
        assert inverse["direction"] == "reverse"
        updated = await commands.update(
            admin.id,
            TARGET,
            contact.id,
            RecordPatch(
                contact.version,
                str(projected["modelRevision"]),
                {TARGET_FIELD: []},
            ),
        )
        assert updated.version == contact.version + 1
        assert (await reader.get(SOURCE, order.id)).version == order.version + 1
        await assert_published_relation(harness, original, "orders", ())

    run_identity_scenario(scenario, timeout=60)


def test_obsolete_prepared_format_rebuilds_inverse_key_from_applied_source() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        bundle = mapping((await service.export(admin.id))["bundle"])
        cast("list[object]", bundle["entities"]).extend(relation_documents())
        await publish(service, admin.id, bundle)
        seed, producer, consumer = Registry(), Registry(), Registry()
        cache = SharedCache(MemoryBackend(), "relation-description-keys", 1)
        producer.configure_metadata_cache(cache)
        consumer.configure_metadata_cache(cache)
        try:
            await seed.warm(harness.database.engine)
            stamp = seed.ready_stamp
            assert stamp is not None
            catalogue = await seed.copy_prepared(stamp)
            assert catalogue is not None
            current_key = prepared_key(stamp)
            old_key = replace(
                current_key,
                revision=(
                    f"7:{stamp.generation}:{stamp.source_revision}:{stamp.identity_revision}"
                ),
            )
            previous = mapping(json.loads(encode_prepared(stamp, catalogue)))
            previous.update(format=7, revision=old_key.revision)
            old_payload = json.dumps(previous).encode()
            assert await cache.put(old_key, old_payload, ttl_seconds=60)
            # An obsolete envelope at the current key must also be a cache miss.
            assert await cache.put(current_key, old_payload, ttl_seconds=60)
            await producer.warm(harness.database.engine)
            regenerated = await cache.get(current_key)
            assert regenerated is not None
            assert regenerated != old_payload
            assert mapping(json.loads(regenerated))["format"] == int(
                current_key.revision.split(":", 1)[0]
            )
            assert await cache.get(old_key) == old_payload
            with (
                patch.object(
                    CalculationCatalogue, "__init__", side_effect=AssertionError
                ),
                patch.object(
                    Registry, "definition_from_snapshot", side_effect=AssertionError
                ),
            ):
                await consumer.warm(harness.database.engine)
            restored = await consumer.copy_prepared(stamp)
            assert restored is not None
            relation = restored.relations.get(SOURCE, RELATION)
            assert relation.spec.target_key == "orders"
            assert restored.relations.endpoint(TARGET, TARGET_FIELD) is relation
            assert relation.id == catalogue.relations.get(SOURCE, RELATION).id
            assert producer.ready_stamp == consumer.ready_stamp == stamp
        finally:
            await seed.close()
            await producer.close()
            await consumer.close()

    run_identity_scenario(scenario, timeout=60)
