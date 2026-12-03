"""Catalog revisions survive real Redis transfer and isolated publication rollback."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from unittest.mock import patch

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.options.sources import source_for_field
from mp_crm.records.metadata_publication import (
    METADATA_POINTER,
    MetadataPublication,
    decode_metadata_pointer,
)
from mp_crm.records.prepared_codec import prepared_key
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from tests.test_identity_postgres import run_identity_scenario
from tests.test_metadata_publication_postgres import setup
from tests.test_option_catalogs import catalog_bundle

if TYPE_CHECKING:
    from mp_crm.records.models import AppliedPublicationStamp
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def catalog_and_rules_without_database_or_compiler(
    consumer: Registry,
) -> tuple[str, object]:
    async with AsyncSession() as session:
        with (
            patch.object(session, "execute", side_effect=AssertionError),
            patch.object(session, "connection", side_effect=AssertionError),
            patch.object(CalculationCatalogue, "__init__", side_effect=AssertionError),
        ):
            definition = await consumer.get(session, "CatalogExample")
            field = definition.field("status")
            rules = cast("list[dict[str, object]]", field.config["optionRules"])
            return source_for_field(field).items[0].label, rules[0]["conditions"]


def conditions(value: str) -> list[dict[str, object]]:
    return [{"field": "name", "op": "eq", "value": value}]


def status_config(document: dict[str, object]) -> dict[str, object]:
    entities = cast("list[dict[str, object]]", document["entities"])
    fields = cast("dict[str, dict[str, object]]", entities[0]["fields"])
    return cast("dict[str, object]", fields["status"]["config"])


def initial_bundle() -> ConfigurationBundle:
    source = catalog_bundle()
    status_config(source)["optionRules"] = [
        {"conditions": conditions("First"), "optionKeys": ["new"]}
    ]
    return ConfigurationBundle.parse(source)


def first_item(document: dict[str, object]) -> dict[str, object]:
    catalogs = cast("list[dict[str, object]]", document["catalogs"])
    return cast("list[dict[str, object]]", catalogs[0]["items"])[0]


def test_shared_source_cache_changes_revision_and_rollback_keeps_published_data() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        initial = initial_bundle()

        async def publish(bundle: ConfigurationBundle) -> None:
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection,
                    list(bundle.definitions),
                    publication=PublicationOptions(option_catalogs=bundle.catalogs),
                )

        await publish(initial)
        backend, cache, store, deployment = setup(harness)
        producer, consumer = Registry(), Registry()
        owner = MetadataPublication(producer, harness.database.engine, cache, store)
        reader = MetadataPublication(consumer, harness.database.engine, cache, store)
        stamps: list[AppliedPublicationStamp] = []

        try:
            await owner.refresh()
            first = decode_metadata_pointer(await store.read(METADATA_POINTER))
            assert first is not None
            stamps.append(first)
            assert await catalog_and_rules_without_database_or_compiler(consumer) == (
                "New",
                conditions("First"),
            )
            changed = initial.payload()
            item = first_item(changed)
            item["label"] = "Updated"
            item["active"] = False
            rules = cast(
                "list[dict[str, object]]", status_config(changed)["optionRules"]
            )
            rules[0]["conditions"] = conditions("Updated")
            updated = ConfigurationBundle.parse(changed)
            await publish(updated)
            await owner.refresh()
            second = decode_metadata_pointer(await store.read(METADATA_POINTER))
            assert second is not None
            assert second != first
            stamps.append(second)
            assert await catalog_and_rules_without_database_or_compiler(consumer) == (
                "Updated",
                conditions("Updated"),
            )
            item["label"] = "Rolled back"
            rules[0]["conditions"] = conditions("Rolled back")
            rolled_back = ConfigurationBundle.parse(changed)
            async with harness.database.engine.connect() as connection:
                transaction = await connection.begin()
                await applier.apply_definitions(
                    connection,
                    list(rolled_back.definitions),
                    publication=PublicationOptions(
                        option_catalogs=rolled_back.catalogs
                    ),
                )
                await transaction.rollback()
            await owner.refresh()
            assert decode_metadata_pointer(await store.read(METADATA_POINTER)) == second
            assert await catalog_and_rules_without_database_or_compiler(consumer) == (
                "Updated",
                conditions("Updated"),
            )
        finally:
            await owner.close()
            await reader.close()
            await backend.invalidate(METADATA_POINTER.storage_key(deployment))
            for stamp in stamps:
                await cache.invalidate(prepared_key(stamp))
            await backend.close()

    run_identity_scenario(scenario, timeout=60)


def test_rule_only_publication_advances_prepared_generation_and_rollback_does_not() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)

        async def publish(
            bundle: ConfigurationBundle, *, rollback: bool = False
        ) -> None:
            async with harness.database.engine.connect() as connection:
                transaction = await connection.begin()
                await applier.apply_definitions(
                    connection,
                    list(bundle.definitions),
                    publication=PublicationOptions(option_catalogs=bundle.catalogs),
                )
                if rollback:
                    await transaction.rollback()
                else:
                    await transaction.commit()

        initial = initial_bundle()
        await publish(initial)
        backend, cache, store, deployment = setup(harness)
        owner = MetadataPublication(Registry(), harness.database.engine, cache, store)
        consumer = Registry()
        reader = MetadataPublication(consumer, harness.database.engine, cache, store)
        stamps: list[AppliedPublicationStamp] = []
        try:
            await owner.refresh()
            first = decode_metadata_pointer(await store.read(METADATA_POINTER))
            assert first is not None
            stamps.append(first)
            assert await catalog_and_rules_without_database_or_compiler(consumer) == (
                "New",
                conditions("First"),
            )
            changed = initial.payload()
            rules = cast(
                "list[dict[str, object]]", status_config(changed)["optionRules"]
            )
            rules[0]["conditions"] = conditions("Rule only")
            updated = ConfigurationBundle.parse(changed)
            assert updated.catalogs == initial.catalogs
            await publish(updated)
            await owner.refresh()
            second = decode_metadata_pointer(await store.read(METADATA_POINTER))
            assert second is not None
            assert second != first
            stamps.append(second)
            assert await catalog_and_rules_without_database_or_compiler(consumer) == (
                "New",
                conditions("Rule only"),
            )
            rules[0]["conditions"] = conditions("Rolled back")
            await publish(ConfigurationBundle.parse(changed), rollback=True)
            await owner.refresh()
            assert decode_metadata_pointer(await store.read(METADATA_POINTER)) == second
            assert await catalog_and_rules_without_database_or_compiler(consumer) == (
                "New",
                conditions("Rule only"),
            )
        finally:
            await owner.close()
            await reader.close()
            await backend.invalidate(METADATA_POINTER.storage_key(deployment))
            for stamp in stamps:
                await cache.invalidate(prepared_key(stamp))
            await backend.close()

    run_identity_scenario(scenario, timeout=60)
