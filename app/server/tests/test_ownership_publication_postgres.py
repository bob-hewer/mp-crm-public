"""Publish ownership changes and inverse fields without losing records or grants."""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import select

from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import Permission, RecordQuery
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.access.relation_request import RelationAddress
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import ObjectDefinition, RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def _entity(bundle: dict[str, object], key: str = "Contact") -> dict[str, object]:
    return next(
        item
        for item in cast("list[dict[str, object]]", bundle["entities"])
        if item["key"] == key
    )


def _fields(entity: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", entity["fields"])


def _relations(entity: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", entity.setdefault("relations", {}))


def _add_assignment(
    entity: dict[str, object], *, field: str = "assignee", owner: bool = True
) -> None:
    _fields(entity)[field] = {"type": "relation", "storage": "relation"}
    _relations(entity)[field] = {
        "kind": "many_to_one",
        "sourceField": field,
        "target": "User",
    }
    if owner:
        cast("dict[str, object]", entity.setdefault("access", {}))["ownerField"] = field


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


async def _create(
    harness: IdentityHarness, actor: UUID, key: str = "Contact", **values: object
) -> RecordResult:
    metadata = await harness.container.get(AuthorizedMetadata)
    model = await metadata.get(actor, key)
    commands = await harness.container.get(AuthorizedRecordCommands)
    return await commands.create(
        actor, key, RecordCreate(str(model["modelRevision"]), {"name": "Row", **values})
    )


async def _definition(
    harness: IdentityHarness, key: str = "Contact"
) -> ObjectDefinition:
    registry = await harness.container.get(Registry)
    async with harness.database.engine.connect() as connection:
        return await registry.get(connection, key)


async def _edges(
    harness: IdentityHarness, key: str = "assignee", source: str = "Contact"
) -> tuple[UUID, tuple[tuple[UUID, UUID], ...]]:
    registry = await harness.container.get(Registry)
    async with harness.database.engine.connect() as connection:
        relation = RelationGraph(await registry.all(connection)).get(source, key)
        table = relation_table(relation)
        rows = await connection.execute(
            select(table.c.source_id, table.c.target_id).order_by(table.c.source_id)
        )
        return relation.id, tuple((row.source_id, row.target_id) for row in rows)


async def _owned_contact(
    harness: IdentityHarness,
) -> tuple[UUID, ConfigurationAdministration, RecordResult]:
    admin = await harness.bootstrap()
    service = await harness.container.get(ConfigurationAdministration)
    bundle = await _bundle(service, admin.id)
    _add_assignment(_entity(bundle))
    await _publish(service, admin.id, bundle)
    return admin.id, service, await _create(harness, admin.id)


def test_populated_contact_enable_preserves_legacy_rows_and_initializes_new_owner() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        legacy = await _create(harness, admin.id, name="Legacy contact")
        before = await _definition(harness)
        service = await harness.container.get(ConfigurationAdministration)
        bundle = await _bundle(service, admin.id)
        _add_assignment(_entity(bundle))
        await service.preview(admin.id, bundle)
        assert (await _definition(harness)).snapshot == before.snapshot
        await _publish(service, admin.id, bundle)
        applied = await _definition(harness)
        assert applied.id == before.id
        assert applied.field("name").id == before.field("name").id
        reader = await harness.container.get(RecordReader)
        loaded = await reader.get("Contact", legacy.id)
        assert loaded.version == legacy.version
        assert loaded.values["name"] == "Legacy contact"
        assert (await _edges(harness))[1] == ()
        created = await _create(harness, admin.id)
        assert created.version == 1
        assert (await _edges(harness))[1] == ((created.id, admin.id),)
        policies = await harness.container.get(RolePolicies)
        catalogue = await policies.catalogue(admin.id)
        contact = next(
            item
            for item in cast("list[dict[str, object]]", catalogue["objects"])
            if item["key"] == "Contact"
        )
        assert contact["ownerField"] == "assignee"

    run_identity_scenario(scenario)


def test_enabling_owner_reuses_existing_assignment_edges_and_field_identity() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        bundle = await _bundle(service, admin.id)
        _add_assignment(_entity(bundle), field="accountManager", owner=False)
        await _publish(service, admin.id, bundle)
        await _create(harness, admin.id, accountManager=str(admin.id))
        before = await _definition(harness)
        existing = await _edges(harness, "accountManager")
        bundle = await _bundle(service, admin.id)
        _entity(bundle)["access"] = {"ownerField": "accountManager"}
        await _publish(service, admin.id, bundle)
        after = await _definition(harness)
        assert after.field("accountManager").id == before.field("accountManager").id
        assert await _edges(harness, "accountManager") == existing
        created = await _create(harness, admin.id)
        assert (created.id, admin.id) in (await _edges(harness, "accountManager"))[1]

    run_identity_scenario(scenario)


def test_group_only_contact_can_gain_owner_without_changing_group_assignments() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        bundle = await _bundle(service, admin.id)
        contact = _entity(bundle)
        _fields(contact)["team"] = {"type": "relation"}
        _relations(contact)["team"] = {
            "kind": "many_to_one",
            "sourceField": "team",
            "target": "Group",
        }
        contact["access"] = {"groupField": "team"}
        await _publish(service, admin.id, bundle)
        catalogue = await harness.container.get(AccessCatalogue)
        group = await catalogue.create(admin.id, "Group", {"name": "Team"})
        old_record = await _create(harness, admin.id, team=str(group.id))
        before = await _definition(harness)
        group_edges = await _edges(harness, "team")
        bundle = await _bundle(service, admin.id)
        _add_assignment(_entity(bundle))
        await _publish(service, admin.id, bundle)
        after = await _definition(harness)
        assert after.owner_field == "assignee"
        assert after.group_field == "team"
        assert after.field("team").id == before.field("team").id
        assert await _edges(harness, "team") == group_edges
        assert group_edges[1] == ((old_record.id, group.id),)
        assert (await _edges(harness))[1] == ()
        created = await _create(harness, admin.id, team=str(group.id))
        assert (await _edges(harness))[1] == ((created.id, admin.id),)

    run_identity_scenario(scenario)


def test_disabling_unused_owner_retains_edges_and_reenabling_reuses_them() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, owned = await _owned_contact(harness)
        before = await _definition(harness)
        edges = await _edges(harness)
        bundle = await _bundle(service, actor)
        _entity(bundle)["access"] = {}
        await _publish(service, actor, bundle)
        disabled = await _definition(harness)
        assert disabled.owner_field is None
        assert disabled.field("assignee").id == before.field("assignee").id
        assert disabled.relations == before.relations
        assert await _edges(harness) == edges
        reader = await harness.container.get(RecordReader)
        assert (await reader.get("Contact", owned.id)).version == owned.version
        unowned = await _create(harness, actor)
        assert await _edges(harness) == edges
        bundle = await _bundle(service, actor)
        _entity(bundle)["access"] = {"ownerField": "assignee"}
        await _publish(service, actor, bundle)
        assert await _edges(harness) == edges
        created = await _create(harness, actor)
        links = (await _edges(harness))[1]
        assert (created.id, actor) in links
        assert (owned.id, actor) in links
        assert all(source != unowned.id for source, _ in links)

    run_identity_scenario(scenario)


def test_own_policy_added_after_preview_blocks_disable_atomically() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, record = await _owned_contact(harness)
        before = await service.export(actor)
        edges = await _edges(harness)
        bundle = deepcopy(cast("dict[str, object]", before["bundle"]))
        _entity(bundle)["access"] = {}
        preview = await service.preview(actor, bundle)
        catalogue = await harness.container.get(AccessCatalogue)
        role = await catalogue.create(actor, "Role", {"name": "Contact owners"})
        policies = await harness.container.get(RolePolicies)
        repository = await harness.container.get(IAccessRepository)
        uow = await harness.container.get(IUnitOfWork)
        await policies.replace(
            actor,
            role.id,
            await uow.execute(repository.revision),
            (Permission("Contact", "read", "own"),),
        )
        policy = await policies.get(actor, role.id)
        with pytest.raises(DefinitionError, match=r"Contact.*own.*permissions"):
            await service.preview(actor, bundle)
        with pytest.raises(DefinitionError, match=r"Contact.*own.*permissions"):
            await service.publish(
                actor,
                bundle,
                expected_revision=str(preview["baseRevision"]),
                expected_source_digest=str(preview["sourceDigest"]),
            )
        applier = await harness.container.get(SchemaApplier)
        with pytest.raises(DefinitionError, match=r"Contact.*own.*permissions"):
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection, [parse_definition(_entity(bundle))]
                )
        assert await service.export(actor) == before
        assert await policies.get(actor, role.id) == policy
        assert await _edges(harness) == edges
        reader = await harness.container.get(RecordReader)
        assert (await reader.get("Contact", record.id)).version == record.version

    run_identity_scenario(scenario)


def test_factory_task_owner_mapping_remains_managed() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        before = await service.export(admin.id)
        bundle = deepcopy(cast("dict[str, object]", before["bundle"]))
        _entity(bundle, "Task")["access"] = {}
        with pytest.raises(ConfigurationInvalidError, match="managed"):
            await service.preview(admin.id, bundle)
        assert await service.export(admin.id) == before

    run_identity_scenario(scenario)


def test_existing_assignment_gains_user_inverse_without_replacing_edges() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, record = await _owned_contact(harness)
        before = await _definition(harness)
        original = await _edges(harness)
        bundle = await _bundle(service, actor)
        _relations(_entity(bundle))["assignee"]["targetField"] = "assignedContacts"
        _fields(_entity(bundle, "User"))["assignedContacts"] = {"type": "relation_many"}
        await _publish(service, actor, bundle)
        after = await _definition(harness)
        assert after.id == before.id
        assert after.field("assignee").id == before.field("assignee").id
        assert await _edges(harness) == original
        relations = await harness.container.get(AuthorizedRelations)
        reverse = await relations.page(
            actor,
            RelationAddress(
                "Contact", "assignee", RecordReference("User", actor), reverse=True
            ),
            RecordQuery(),
        )
        assert [item.id for item in reverse.items] == [record.id]
        metadata = await harness.container.get(AuthorizedMetadata)
        projected = await metadata.get(actor, "User")
        inverse = next(
            item
            for item in cast("list[dict[str, object]]", projected["relations"])
            if item["field"] == "assignedContacts"
        )
        assert inverse["sourceObject"] == "Contact"
        assert inverse["key"] == "assignee"
        assert inverse["direction"] == "reverse"
        created = await _create(harness, actor)
        reverse = await relations.page(
            actor,
            RelationAddress(
                "Contact", "assignee", RecordReference("User", actor), reverse=True
            ),
            RecordQuery(),
        )
        assert {item.id for item in reverse.items} == {record.id, created.id}
        assert (await _edges(harness))[0] == original[0]

    run_identity_scenario(scenario)


def test_required_additive_inverse_still_checks_existing_target_records() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        bundle = await _bundle(service, admin.id)
        source: dict[str, object] = {
            "formatVersion": 2,
            "key": "InverseSource",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}, "target": {"type": "relation"}},
            "relations": {
                "target": {
                    "kind": "many_to_one",
                    "sourceField": "target",
                    "target": "InverseTarget",
                }
            },
        }
        target: dict[str, object] = {
            "formatVersion": 2,
            "key": "InverseTarget",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        }
        cast("list[dict[str, object]]", bundle["entities"]).extend((source, target))
        await _publish(service, admin.id, bundle)
        linked = await _create(harness, admin.id, "InverseTarget")
        await _create(harness, admin.id, "InverseTarget")
        await _create(harness, admin.id, "InverseSource", target=str(linked.id))
        before = await service.export(admin.id)
        edges = await _edges(harness, "target", "InverseSource")
        bundle = deepcopy(cast("dict[str, object]", before["bundle"]))
        _relations(_entity(bundle, "InverseSource"))["target"]["targetField"] = (
            "sources"
        )
        _fields(_entity(bundle, "InverseTarget"))["sources"] = {
            "type": "relation_many",
            "required": True,
        }
        with pytest.raises(DefinitionError, match="required relation endpoint"):
            await service.preview(admin.id, bundle)
        assert await service.export(admin.id) == before
        assert await _edges(harness, "target", "InverseSource") == edges
        _fields(_entity(bundle, "InverseTarget"))["sources"]["required"] = False
        await _publish(service, admin.id, bundle)
        assert await _edges(harness, "target", "InverseSource") == edges

    run_identity_scenario(scenario)
