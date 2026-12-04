"""Grouped preview paging, references and row/field ACL on real PostgreSQL."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission, RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_request import RelationAddress
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.errors import RecordNotFoundError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.storage import identity_table
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PREVIEW_LIMIT = 50


def documents() -> list[dict[str, object]]:
    def plain(key: str, fields: dict[str, object]) -> dict[str, object]:
        return {
            "formatVersion": 2,
            "key": key,
            "titleField": "name",
            "fields": {"name": {"type": "short_text", "required": True}, **fields},
        }

    anchor = plain(
        "BatchAnchor",
        {
            "owner": {"type": "relation"},
            "targets": {"type": "relation_many"},
            "parent": {"type": "relation"},
        },
    )
    anchor["access"] = {"ownerField": "owner"}
    anchor["relations"] = {
        "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"},
        "targets": {
            "kind": "many_to_many",
            "sourceField": "targets",
            "target": "BatchTarget",
            "targetField": "anchors",
        },
        "parent": {
            "kind": "polymorphic_to_one",
            "sourceField": "parent",
            "allowedTargets": ["BatchTarget", "BatchOther"],
        },
    }
    target = plain(
        "BatchTarget",
        {
            "owner": {"type": "relation"},
            "anchors": {"type": "relation_many"},
            "secret": {"type": "short_text"},
            "virtual": {
                "type": "integer",
                "storage": "virtual",
                "formula": {"enabled": True, "expression": "1"},
            },
        },
    )
    target["access"] = {"ownerField": "owner"}
    target["relations"] = {
        "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"}
    }
    return [anchor, target, plain("BatchOther", {})]


def reference(record: RecordResult) -> RecordReference:
    return RecordReference(record.object_key, record.id)


async def seed_edges(
    harness: IdentityHarness,
    source: str,
    key: str,
    pairs: tuple[tuple[RecordReference, RecordReference], ...],
) -> None:
    """Fixture rows use real FK/cardinality constraints; the test changes only reads."""
    async with harness.database.engine.begin() as connection:
        registry = await harness.container.get(Registry)
        relation = RelationGraph(await registry.all(connection)).get(source, key)
        table = relation_table(relation)
        await connection.execute(
            table.insert(),
            [
                {
                    "source_id": anchor.record_id,
                    "target_id": target.record_id,
                    **(
                        {"target_object_id": relation.target(target.object_key).id}
                        if "target_object_id" in table.c
                        else {}
                    ),
                }
                for anchor, target in pairs
            ],
        )


async def grant(
    harness: IdentityHarness,
    admin: UUID,
    actor: UUID,
    permissions: tuple[Permission, ...],
) -> UUID:
    role = await (await harness.container.get(AccessCatalogue)).create(
        admin, "Role", {"name": "Preview reader"}
    )
    uow = await harness.container.get(IUnitOfWork)
    repository = await harness.container.get(IAccessRepository)
    revision = await uow.execute(repository.revision, read=True)
    await (await harness.container.get(RolePolicies)).replace(
        admin,
        role.id,
        revision,
        (*permissions, Permission("$admin.crm", "read", "all")),
    )
    revision = await uow.execute(repository.revision, read=True)
    await (await harness.container.get(AccessBindings)).set(
        admin, BindingChange("user_role", actor, role.id, revision, enabled=True)
    )
    return role.id


def test_preview_limit_total_order_empty_and_virtual_values() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, documents())
        writer = await harness.container.get(RecordWriter)
        anchors = [
            await writer.create("BatchAnchor", {"name": name})
            for name in ("A", "B", "Empty")
        ]
        targets = [
            await writer.create("BatchTarget", {"name": str(index)})
            for index in range(53)
        ]
        # Imported records can share a timestamp. Put the largest active UUID
        # first by its creation date and let the remaining UUIDs break the tie.
        active_ids = sorted(target.id for target in targets[:-1])
        first_id = active_ids[-1]
        expected_ids = [first_id, *active_ids[:-1]]
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                identity_table.update()
                .where(identity_table.c.id.in_([target.id for target in targets]))
                .values(created_at=datetime(2024, 1, 2, tzinfo=UTC))
            )
            await connection.execute(
                identity_table.update()
                .where(identity_table.c.id == first_id)
                .values(created_at=datetime(2024, 1, 1, tzinfo=UTC))
            )
        await seed_edges(
            harness,
            "BatchAnchor",
            "targets",
            tuple(
                (reference(anchor), reference(target))
                for anchor in anchors[:2]
                for target in targets
            ),
        )
        await writer.archive("BatchTarget", targets[-1].id, targets[-1].version)
        relations = await harness.container.get(AuthorizedRelations)
        addresses = tuple(
            RelationAddress("BatchAnchor", "targets", reference(anchor))
            for anchor in anchors
        )
        pages = await relations.previews(admin.id, addresses, "BatchTarget")
        for address in addresses[:2]:
            page = pages[address.anchor.record_id]
            expected = await relations.page(
                admin.id, address, RecordQuery(limit=50), related_object="BatchTarget"
            )
            assert page == expected
            assert page.total == len(targets) - 1
            assert [row.id for row in page.items] == expected_ids[:PREVIEW_LIMIT]
            assert all(row.values["virtual"] == 1 for row in page.items)
        assert pages[anchors[-1].id].items == ()
        assert pages[anchors[-1].id].total == 0
        uow = await harness.container.get(IUnitOfWork)
        query = await harness.container.get(AuthorizedRecordQueries)
        repository = await harness.container.get(RecordRepository)
        with (
            patch.object(
                query,
                "related_labels",
                side_effect=AssertionError("No labels for identities"),
            ),
            patch.object(
                repository, "identities", wraps=repository.identities
            ) as identities,
        ):
            value = await uow.execute(
                lambda: relations.field_value(
                    admin.id, "BatchAnchor", anchors[0].id, "targets"
                ),
                read=True,
            )
            assert value == [str(record_id) for record_id in expected_ids]
            assert identities.call_count == 1

    run_identity_scenario(scenario)


def test_preview_preserves_own_target_labels_and_field_denial() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, documents())
        member = await (await harness.container.get(UserAdministration)).create(
            admin.id,
            email="preview@example.com",
            display_name="Preview",
            password=password_value(),
        )
        permissions = (
            Permission("BatchAnchor", "read", "own"),
            Permission("BatchTarget", "read", "own"),
            Permission("BatchTarget", "read", "denied", "secret"),
        )
        role = await grant(harness, admin.id, member.id, permissions)
        writer = await harness.container.get(RecordWriter)
        anchors = [
            await writer.create("BatchAnchor", {"name": name})
            for name in ("Own", "Foreign")
        ]
        targets = [
            await writer.create("BatchTarget", {"name": name, "secret": "Hidden"})
            for name in ("Own", "Foreign")
        ]
        await seed_edges(
            harness,
            "BatchAnchor",
            "owner",
            (
                (reference(anchors[0]), reference(member)),
                (reference(anchors[1]), reference(admin)),
            ),
        )
        await seed_edges(
            harness,
            "BatchTarget",
            "owner",
            (
                (reference(targets[0]), reference(member)),
                (reference(targets[1]), reference(admin)),
            ),
        )
        await seed_edges(
            harness,
            "BatchAnchor",
            "targets",
            tuple((reference(anchors[0]), reference(target)) for target in targets),
        )
        relations = await harness.container.get(AuthorizedRelations)
        addresses = tuple(
            RelationAddress("BatchAnchor", "targets", reference(anchor))
            for anchor in anchors
        )
        page = (await relations.previews(member.id, addresses[:1], "BatchTarget"))[
            anchors[0].id
        ]
        reader = await harness.container.get(RecordReader)
        with patch.object(
            reader, "visible_ids", wraps=reader.visible_ids
        ) as visibility:
            assert page == await relations.page(
                member.id, addresses[0], RecordQuery(), related_object="BatchTarget"
            )
            target_visibility = [
                call
                for call in visibility.call_args_list
                if call.args[0] == "BatchTarget"
            ]
            assert len(target_visibility) == 1
            assert set(target_visibility[0].args[1]) == {row.id for row in targets}
        own, foreign = (
            {row.id: row for row in page.items}[targets[0].id],
            {row.id: row for row in page.items}[targets[1].id],
        )
        assert "secret" not in own.values
        assert own.values["virtual"] == 1
        assert foreign.values == {}
        assert foreign.reference_label == "Foreign"
        assert foreign.reference_readable is False
        assert foreign.created_at == datetime(1970, 1, 1, tzinfo=UTC)
        with pytest.raises(RecordNotFoundError):
            await relations.previews(member.id, addresses, "BatchTarget")
        repository = await harness.container.get(IAccessRepository)
        uow = await harness.container.get(IUnitOfWork)
        policies = await harness.container.get(RolePolicies)
        revision = await uow.execute(repository.revision, read=True)
        await policies.replace(
            admin.id,
            role,
            revision,
            (
                Permission("$admin.crm", "read", "all"),
                Permission("BatchAnchor", "read", "own"),
            ),
        )
        denied_targets = (
            await relations.previews(member.id, addresses[:1], "BatchTarget")
        )[anchors[0].id]
        assert all(
            row.values == {} and not row.reference_readable
            for row in denied_targets.items
        )
        assert await uow.execute(
            lambda: relations.field_value(
                member.id, "BatchAnchor", anchors[0].id, "targets"
            ),
            read=True,
        ) == [
            str(row.id)
            for row in sorted(targets, key=lambda row: (row.created_at, row.id))
        ]
        with pytest.raises(RecordNotFoundError):
            await uow.execute(
                lambda: relations.field_value(
                    member.id, "BatchAnchor", anchors[1].id, "targets"
                ),
                read=True,
            )
        revision = await uow.execute(repository.revision, read=True)
        await policies.replace(
            admin.id,
            role,
            revision,
            (
                Permission("BatchAnchor", "read", "own"),
                Permission("BatchAnchor", "read", "denied", "targets"),
                Permission("$admin.crm", "read", "all"),
            ),
        )
        with pytest.raises(AccessDeniedError):
            await relations.previews(member.id, addresses[:1], "BatchTarget")
        with pytest.raises(AccessDeniedError):
            await uow.execute(
                lambda: relations.field_value(
                    member.id, "BatchAnchor", anchors[0].id, "targets"
                ),
                read=True,
            )

    run_identity_scenario(scenario)


def test_reverse_and_polymorphic_groups_match_individual_pages() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, documents())
        writer = await harness.container.get(RecordWriter)
        anchors = [
            await writer.create("BatchAnchor", {"name": name}) for name in ("A", "B")
        ]
        target = await writer.create("BatchTarget", {"name": "Target"})
        other = await writer.create("BatchOther", {"name": "Other"})
        await seed_edges(
            harness,
            "BatchAnchor",
            "targets",
            tuple((reference(anchor), reference(target)) for anchor in anchors),
        )
        await seed_edges(
            harness,
            "BatchAnchor",
            "parent",
            (
                (reference(anchors[0]), reference(target)),
                (reference(anchors[1]), reference(other)),
            ),
        )
        relations = await harness.container.get(AuthorizedRelations)
        forwards = tuple(
            RelationAddress("BatchAnchor", "parent", reference(anchor))
            for anchor in anchors
        )
        pages = await relations.previews(admin.id, forwards, "BatchTarget")
        assert pages[anchors[0].id].items[0].id == target.id
        assert pages[anchors[1].id].total == 0
        uow = await harness.container.get(IUnitOfWork)
        assert await uow.execute(
            lambda: relations.field_value(
                admin.id, "BatchAnchor", anchors[1].id, "parent"
            ),
            read=True,
        ) == {"objectKey": "BatchOther", "recordId": str(other.id)}
        assert await uow.execute(
            lambda: relations.field_value(
                admin.id, "BatchTarget", target.id, "anchors"
            ),
            read=True,
        ) == [
            str(row.id)
            for row in sorted(anchors, key=lambda row: (row.created_at, row.id))
        ]

        for key, records in (("targets", (target,)), ("parent", (target, other))):
            reverse = tuple(
                RelationAddress("BatchAnchor", key, reference(record), reverse=True)
                for record in records
            )
            pages = await relations.previews(admin.id, reverse, "BatchAnchor")
            for address in reverse:
                assert pages[address.anchor.record_id] == await relations.page(
                    admin.id, address, RecordQuery(), related_object="BatchAnchor"
                )
        with pytest.raises(RecordNotFoundError):
            await relations.previews(
                admin.id,
                (
                    RelationAddress(
                        "BatchAnchor",
                        "targets",
                        RecordReference("BatchAnchor", uuid4()),
                    ),
                ),
                "BatchTarget",
            )

    run_identity_scenario(scenario)
