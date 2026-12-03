"""Published inverse polymorphic endpoints use the ordinary record boundaries."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import Permission, RecordQuery
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.access.relation_hydration import RelationHydration
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.collaboration.tables import feed
from mp_crm.orm.record_deletion import drain_record_edges
from mp_crm.orm.relations.tables import relation_query_table
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.analytics_queries import AnalyticsQueries
from mp_crm.records.errors import VersionConflictError
from mp_crm.records.field_editing import FieldAddress
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_polymorphic_relation_runtime import mapping, runtime_documents
from tests.test_relation_previews_batch_postgres import grant

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
LINKED_VERSION = 2
MOVED_VERSION = 3
CLEARED_VERSION = 4


@dataclass(frozen=True)
class RuntimeFixture:
    harness: IdentityHarness
    actor: UUID
    revision: str

    async def create(self, key: str, **values: object) -> RecordResult:
        commands = await self.harness.container.get(AuthorizedRecordCommands)
        return await commands.create(
            self.actor, key, RecordCreate(self.revision, values)
        )

    async def update(self, record: RecordResult, **values: object) -> RecordResult:
        commands = await self.harness.container.get(AuthorizedRecordCommands)
        reader = await self.harness.container.get(RecordReader)
        current = await reader.get(record.object_key, record.id)
        return await commands.update(
            self.actor,
            record.object_key,
            record.id,
            RecordPatch(current.version, self.revision, values),
        )

    async def value(self, record: RecordResult, field: str) -> object:
        relations = await self.harness.container.get(AuthorizedRelations)
        uow = await self.harness.container.get(IUnitOfWork)
        return await uow.execute(
            lambda: relations.field_value(
                self.actor, record.object_key, record.id, field
            ),
            read=True,
        )

    async def edges(self) -> set[tuple[UUID, str, UUID]]:
        registry = await self.harness.container.get(Registry)
        async with self.harness.database.engine.connect() as connection:
            graph = RelationGraph(await registry.all(connection))
            relation = graph.get("PolyItem", "link")
            targets = {target.id: target.key for target in relation.targets}
            table = relation_query_table(relation)
            return {
                (row["source_id"], targets[row["target_object_id"]], row["target_id"])
                for row in (await connection.execute(select(table))).mappings()
            }


async def publish_runtime(
    harness: IdentityHarness, documents: list[dict[str, object]] | None = None
) -> RuntimeFixture:
    actor = await harness.bootstrap()
    administration = await harness.container.get(ConfigurationAdministration)
    bundle = mapping((await administration.export(actor.id))["bundle"])
    cast("list[object]", bundle["entities"]).extend(
        runtime_documents() if documents is None else documents
    )
    preview = await administration.preview(actor.id, bundle)
    await administration.publish(
        actor.id,
        bundle,
        expected_revision=str(preview["baseRevision"]),
        expected_source_digest=str(preview["sourceDigest"]),
    )
    metadata = await harness.container.get(AuthorizedMetadata)
    revision = str((await metadata.get(actor.id, "PolyItem"))["modelRevision"])
    return RuntimeFixture(harness, actor.id, revision)


def typed(record: RecordResult) -> dict[str, str]:
    return {"objectKey": record.object_key, "recordId": str(record.id)}


@pytest.mark.parametrize("many", [False, True])
def test_inverse_and_forward_edits_share_edges_versions_and_record_values(
    *, many: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await publish_runtime(harness, runtime_documents(many=many))
        order = await case.create("PolyOrder", name="Order", amount=7)
        contact = await case.create("PolyContact", name="Contact", amount=40)
        item = await case.create("PolyItem", name="Item", amount=3)
        reader = await harness.container.get(RecordReader)
        await case.update(order, items={"add": [str(item.id)], "remove": []})
        assert await case.edges() == {(item.id, "PolyOrder", order.id)}
        assert await case.value(item, "link") == (
            [typed(order)] if many else typed(order)
        )
        assert await case.value(order, "items") == [str(item.id)]
        assert (await reader.get("PolyItem", item.id)).version == LINKED_VERSION
        assert (await reader.get("PolyOrder", order.id)).version == LINKED_VERSION
        await case.update(order, items={"add": [str(item.id)], "remove": []})
        assert (await reader.get("PolyOrder", order.id)).version == LINKED_VERSION

        await case.update(item, link=[typed(contact)] if many else typed(contact))
        assert await case.edges() == {(item.id, "PolyContact", contact.id)}
        assert await case.value(order, "items") == []
        assert await case.value(contact, "services") == [str(item.id)]
        assert (await reader.get("PolyItem", item.id)).version == MOVED_VERSION
        assert (await reader.get("PolyOrder", order.id)).version == MOVED_VERSION
        assert (await reader.get("PolyContact", contact.id)).version == LINKED_VERSION

        queries = await harness.container.get(AuthorizedRecordQueries)
        hydrated = await queries.get(
            case.actor,
            "PolyContact",
            contact.id,
            hydration=RelationHydration(("services",)),
        )
        assert hydrated.relation_previews is not None
        preview = hydrated.relation_previews["services"]
        assert preview is not None
        assert [row.id for row in preview.items] == [item.id]
        assert preview.total == 1

        relations = await harness.container.get(AuthorizedRelations)
        result = await relations.mutate(
            case.actor,
            RelationRequest(
                RelationAddress(
                    "PolyItem",
                    "link",
                    RecordReference("PolyContact", contact.id),
                    reverse=True,
                ),
                hydrated.version,
                case.revision,
                "unlink",
                RecordReference("PolyItem", item.id),
            ),
        )
        assert result.changed
        assert result.anchor.version == MOVED_VERSION
        assert (await reader.get("PolyItem", item.id)).version == CLEARED_VERSION
        assert await case.edges() == set()

    run_identity_scenario(scenario, timeout=90)


def test_forward_write_checks_the_second_target_inverse_permission_and_edit_lock() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        case = await publish_runtime(harness)
        contact = await case.create("PolyContact", name="Contact")
        item = await case.create("PolyItem", name="Before")
        user = await (await harness.container.get(UserAdministration)).create(
            case.actor,
            email="poly-editor@example.com",
            display_name="Editor",
            password=password_value(),
        )
        await grant(
            harness,
            case.actor,
            user.id,
            (
                *(
                    Permission(key, action, "all")
                    for key in ("PolyItem", "PolyContact", "PolyOrder")
                    for action in ("read", "create", "update", "relate")
                ),
                Permission("PolyContact", "update", "denied", "services"),
            ),
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        with pytest.raises(AccessDeniedError):
            await commands.update(
                user.id,
                "PolyItem",
                item.id,
                RecordPatch(
                    item.version,
                    case.revision,
                    {"name": "Forbidden", "link": typed(contact)},
                ),
            )
        reader = await harness.container.get(RecordReader)
        current = await reader.get("PolyItem", item.id)
        assert current.version == item.version
        assert current.values["name"] == "Before"
        assert await case.edges() == set()

        editing = await harness.container.get(FieldEditing)
        address = FieldAddress("PolyContact", contact.id, "services")
        connection, token = uuid4(), str(uuid4())
        await editing.command(case.actor, connection, address, token, "begin")
        await editing.command(case.actor, connection, address, token, "priority")
        with pytest.raises(VersionConflictError):
            await case.update(item, name="Locked", link=typed(contact))
        assert (await reader.get("PolyItem", item.id)).values["name"] == "Before"
        assert (await reader.get("PolyContact", contact.id)).version == contact.version
        assert await case.edges() == set()
        await editing.command(case.actor, connection, address, token, "end")
        await case.update(item, link=typed(contact))
        assert await case.edges() == {(item.id, "PolyContact", contact.id)}

    run_identity_scenario(scenario, timeout=90)


def test_both_endpoint_filters_dynamic_values_and_aggregates_select_typed_records() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        case = await publish_runtime(harness)
        order = await case.create("PolyOrder", name="Order", amount=7)
        contact = await case.create("PolyContact", name="Contact", amount=40)
        wanted = await case.create(
            "PolyItem", name="Wanted", amount=7, link=typed(order)
        )
        other = await case.create(
            "PolyItem", name="Other", amount=40, link=typed(contact)
        )
        queries = await harness.container.get(AuthorizedRecordQueries)
        for key, field, target, expected in (
            ("PolyItem", "link", order, wanted),
            ("PolyOrder", "items", wanted, order),
            ("PolyContact", "services", other, contact),
        ):
            page = await queries.page(
                case.actor,
                key,
                RecordQuery(
                    filters=[{"field": field, "op": "has", "value": typed(target)}]
                ),
            )
            assert [row.id for row in page.items] == [expected.id]
            assert page.total == 1
        dynamic = await queries.page(
            case.actor,
            "PolyItem",
            RecordQuery(
                filters=[
                    {
                        "field": "amount",
                        "op": "eq",
                        "value": {"$field": "link.amount", "$object": "PolyOrder"},
                    }
                ]
            ),
        )
        assert [row.id for row in dynamic.items] == [wanted.id]
        analytics = await harness.container.get(AnalyticsQueries)
        for object_key, field, anchor, relation in (
            ("PolyItem", "amount", contact, "link"),
            ("PolyContact", "amount", other, "services"),
        ):
            result = await analytics.aggregate(
                case.actor,
                object_key,
                "sum",
                field,
                None,
                [],
                (anchor.object_key, anchor.id, relation),
            )
            assert result["items"] == [
                {"group": None, "value": "40", "rows": 1, "nonNull": 1}
            ]

    run_identity_scenario(scenario, timeout=90)


def test_second_target_feed_and_edge_draining_keep_inverse_changes() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        documents = runtime_documents()
        documents[2]["feedEnabled"] = True
        mapping(mapping(documents[2]["fields"])["services"])["showInFeed"] = True
        case = await publish_runtime(harness, documents)
        contact = await case.create("PolyContact", name="Contact")
        item = await case.create("PolyItem", name="Item", link=typed(contact))
        async with harness.database.engine.connect() as connection:
            entries = (
                (
                    await connection.execute(
                        select(feed.c.changes).where(feed.c.record_id == contact.id)
                    )
                )
                .scalars()
                .all()
            )
        changes = [
            mapping(mapping(entry)["services"])
            for entry in entries
            if "services" in mapping(entry)
        ]
        assert len(changes) == 1
        assert changes[0]["fieldType"] == "relation_many"
        assert changes[0]["before"] == []
        assert changes[0]["after"] == [{"objectKey": "PolyItem", "id": str(item.id)}]
        writer = await harness.container.get(RecordWriter)
        await writer.archive("PolyItem", item.id, item.version)
        reader = await harness.container.get(RecordReader)
        previous = await reader.get("PolyContact", contact.id)
        unit = await harness.container.get(SqlAlchemyUnitOfWork)
        registry = await harness.container.get(Registry)

        async def drain() -> int:
            graph = await registry.relations(unit.session)
            await registry.catalogue(unit.session)
            return await drain_record_edges(
                unit.session,
                graph.definition("PolyItem"),
                item,
                graph,
                limit=50,
                actor_id=case.actor,
                tables=registry.query_tables(unit.session),
            )

        assert await unit.execute(drain) == 1
        assert await case.edges() == set()
        assert (
            await reader.get("PolyContact", contact.id)
        ).version == previous.version + 1
        assert await case.value(contact, "services") == []

    run_identity_scenario(scenario, timeout=90)
