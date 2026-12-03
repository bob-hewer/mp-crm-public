"""Required polymorphic inverse endpoints use native preflight and DB guards."""

from __future__ import annotations

import json
from copy import deepcopy
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import delete, select, text
from sqlalchemy.exc import IntegrityError

from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.lifecycle import LifecycleCommand
from mp_crm.orm.relations.schema import drop_relation
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from tests.test_identity_postgres import run_identity_scenario
from tests.test_polymorphic_inverse_metadata import documents, relation

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.relations.models import RelationDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def _fields(document: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", document["fields"])


async def _install(
    harness: IdentityHarness, raw: list[dict[str, object]]
) -> RelationDefinition:
    applier = await harness.container.get(SchemaApplier)
    registry = await harness.container.get(Registry)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(connection, list(map(parse_definition, raw)))
        definitions = await registry.all(connection)
        by_key = {item.key: item for item in definitions}
        raw[:] = [
            cast("dict[str, object]", json.loads(by_key[str(item["key"])].snapshot))
            for item in raw
        ]
        return next(
            item
            for item in RelationGraph(definitions).declared()
            if (item.source.key, item.spec.key) == ("PolySource", "parents")
        )


async def _links(
    harness: IdentityHarness,
    definition: RelationDefinition,
    source: UUID,
    targets: tuple[tuple[str, UUID], ...],
) -> None:
    async with harness.database.engine.begin() as connection:
        await connection.execute(
            relation_table(definition).insert(),
            [
                {
                    "source_id": source,
                    "target_object_id": definition.target(key).id,
                    "target_id": record,
                }
                for key, record in targets
            ],
        )


@pytest.mark.parametrize(
    ("target", "field", "index"),
    [("PolyAccount", "sources", 1), ("PolyContact", "relatedSources", 2)],
)
def test_required_inverse_preflight_rejects_unlinked_existing_target_atomically(
    target: str, field: str, index: int
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        raw = documents()
        definition = await _install(harness, raw)
        writer = await harness.container.get(RecordWriter)
        source = await writer.create("PolySource", {"name": "Source"})
        linked = await writer.create(target, {"name": "Linked"})
        missing = await writer.create(target, {"name": "Unlinked"})
        await _links(harness, definition, source.id, ((target, linked.id),))
        registry = await harness.container.get(Registry)
        table = relation_table(definition)
        async with harness.database.engine.connect() as connection:
            before = tuple(await registry.all(connection))
            edges = (await connection.execute(select(table))).all()
        _fields(raw[index])[field]["required"] = True
        with pytest.raises(DefinitionError, match="required relation endpoint"):
            await _install(harness, raw)
        async with harness.database.engine.connect() as connection:
            assert tuple(await registry.all(connection)) == before
            assert (await connection.execute(select(table))).all() == edges
        await _links(harness, definition, source.id, ((target, missing.id),))
        applied = await _install(harness, raw)
        assert applied.id == definition.id
        assert applied.target(target).field(field).required

    run_identity_scenario(scenario)


def test_required_inverse_guards_are_independent_and_follow_lifecycle() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        raw = documents()
        definition = await _install(harness, raw)
        writer = await harness.container.get(RecordWriter)
        source = await writer.create("PolySource", {"name": "Source"})
        account = await writer.create("PolyAccount", {"name": "Account"})
        contact = await writer.create("PolyContact", {"name": "Contact"})
        targets = (("PolyAccount", account.id), ("PolyContact", contact.id))
        await _links(harness, definition, source.id, targets)
        _fields(raw[1])["sources"]["required"] = True
        _fields(raw[2])["relatedSources"]["required"] = True
        definition = await _install(harness, raw)
        table = relation_table(definition)

        for key, record in targets:
            with pytest.raises(IntegrityError, match="Required relation endpoint"):
                await writer.create(key, {"name": "Persistence bypass"})
            with pytest.raises(IntegrityError, match="Required relation endpoint"):
                async with harness.database.engine.begin() as connection:
                    await connection.execute(
                        delete(table).where(table.c.target_id == record)
                    )
        async with harness.database.engine.connect() as connection:
            assert len((await connection.execute(select(table))).all()) == len(targets)

        # Removing one requirement must leave the other target's guard installed.
        _fields(raw[1])["sources"]["required"] = False
        await _install(harness, raw)
        await writer.create("PolyAccount", {"name": "Now optional"})
        with pytest.raises(IntegrityError, match="Required relation endpoint"):
            await writer.create("PolyContact", {"name": "Still required"})

        archived = deepcopy(raw)
        relation(archived[0])["archived"] = True
        for document, key in zip(
            archived, ("parents", "sources", "relatedSources"), strict=True
        ):
            _fields(document)[key]["archived"] = True
        await _install(harness, archived)
        async with harness.database.engine.begin() as connection:
            await connection.execute(delete(table))
        unlinked = await writer.create("PolyContact", {"name": "Archived endpoint"})
        with pytest.raises(DefinitionError, match="required relation endpoint"):
            await _install(harness, raw)
        await _links(
            harness,
            definition,
            source.id,
            (("PolyContact", contact.id), ("PolyContact", unlinked.id)),
        )
        restored = await _install(harness, raw)
        assert restored.id == definition.id
        with pytest.raises(IntegrityError, match="Required relation endpoint"):
            async with harness.database.engine.begin() as connection:
                await connection.execute(delete(table))

        # Native hard deletion removes guards from both the edge and owner tables.
        async with harness.database.engine.begin() as connection:
            await connection.run_sync(drop_relation, restored)
            assert (
                await connection.scalar(
                    text(
                        "SELECT count(*) FROM pg_proc p JOIN pg_namespace n "
                        "ON n.oid=p.pronamespace WHERE n.nspname=current_schema() "
                        "AND p.proname LIKE :prefix"
                    ),
                    {"prefix": "mp_rel_required_" + definition.id.hex[:20] + "%"},
                )
                == 0
            )

    run_identity_scenario(scenario)


def test_protected_inverse_lifecycle_preserves_factory_fields_and_managed_source() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        exported = await service.export(admin.id)
        raw = cast("dict[str, object]", exported["bundle"])
        source = documents()[0]
        relation(source).update(allowedTargets=["Group", "Role"])
        relation(source).pop("targetEndpoints")
        cast("list[dict[str, object]]", raw["entities"]).append(source)
        preview = await service.preview(admin.id, raw)
        await service.publish(
            admin.id,
            raw,
            expected_revision=str(preview["baseRevision"]),
            expected_source_digest=str(preview["sourceDigest"]),
        )
        registry = await harness.container.get(Registry)
        writer = await harness.container.get(RecordWriter)
        catalogue = await harness.container.get(AccessCatalogue)
        record = await writer.create("PolySource", {"name": "Source"})
        group = await catalogue.create(admin.id, "Group", {"name": "Target group"})
        async with harness.database.engine.connect() as connection:
            before = tuple(await registry.all(connection))
        definition = RelationGraph(before).get("PolySource", "parents")
        inverse = definition.spec.inverse_field("Group")
        assert inverse is not None
        await _links(harness, definition, record.id, (("Group", group.id),))
        table = relation_table(definition)
        for operation in ("archive", "restore"):
            current = await service.export(admin.id)
            await service.lifecycle(
                admin.id,
                LifecycleCommand(
                    "Group", "field", inverse, operation, str(current["revision"])
                ),
            )
            async with harness.database.engine.connect() as connection:
                changed = RelationGraph(await registry.all(connection))
                bound = next(
                    item for item in changed.declared() if item.id == definition.id
                )
                assert bound.spec.archived == (operation == "archive")
                assert bound.spec.target_endpoints == definition.spec.target_endpoints
                assert (
                    await connection.execute(select(table.c.target_id))
                ).scalars().all() == [group.id]

        current = await service.export(admin.id)
        assert (
            RelationGraph(before)
            .get("Task", "contexts")
            .spec.inverse_field("PolySource")
            is None
        )
        assert await service.export(admin.id) == current

        await service.lifecycle(
            admin.id,
            LifecycleCommand(
                "Group",
                "field",
                inverse,
                "hard",
                str(current["revision"]),
                confirmation=inverse,
            ),
        )
        async with harness.database.engine.connect() as connection:
            after = tuple(await registry.all(connection))
        graph = RelationGraph(after)
        assert definition.id not in {item.id for item in graph.declared()}
        assert (
            graph.get("Task", "contexts").id
            == RelationGraph(before).get("Task", "contexts").id
        )
        before_fields = {
            (item.key, field.key): field
            for item in before
            if item.key in {"Group", "Role"}
            for field in item.fields
            if field.key != inverse
        }
        assert {
            (item.key, field.key): field
            for item in after
            if item.key in {"Group", "Role"}
            for field in item.fields
        } == before_fields

    run_identity_scenario(scenario)
