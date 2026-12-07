"""Deferred PostgreSQL/HTTP acceptance: relations, ownership and scoped reads."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from http import HTTPStatus
from typing import TYPE_CHECKING, TypedDict, cast
from uuid import UUID, uuid4

from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest

if TYPE_CHECKING:
    import httpx
    from sqlalchemy.engine import Connection

    from mp_crm.core.access.models import PermissionScope
    from tests.test_access_postgres import Case
    from tests.test_identity_postgres import IdentityHarness

import pytest
from sqlalchemy import CheckConstraint, event
from sqlalchemy.exc import IntegrityError
from sqlalchemy.schema import DropConstraint

from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.models import Permission
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.access.schema import AccessSchema
from mp_crm.orm.access.tables import ACCESS_SCHEMA_REVISION
from mp_crm.orm.relations.schema import validate_relation_changes
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference
from tests.replay_support import replay_key
from tests.test_access_postgres import (
    assign_test_role,
    current_policy_revision,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario

pytestmark = pytest.mark.integration
SOURCE = "RelationTask"


class RecordLink(TypedDict):
    objectKey: str
    id: str


class RecordDocument(RecordLink):
    version: int
    modelRevision: str
    values: dict[str, object]


def _mapping(value: object) -> dict[str, object]:
    assert isinstance(value, dict)
    return cast("dict[str, object]", value)


def _documents(*, parent_inverse: str = "auto") -> list[dict[str, object]]:
    def plain(key: str, extras: dict[str, object] | None = None) -> dict[str, object]:
        return {
            "formatVersion": 2,
            "key": key,
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                **(extras or {}),
            },
        }

    source = plain(
        SOURCE,
        {
            "priority": {"type": "integer", "defaultValue": 0},
            "secret": {"type": "short_text"},
            "owner": {"type": "relation"},
            "group": {"type": "relation"},
            "project": {"type": "relation"},
            "detail": {"type": "relation"},
            "tags": {"type": "relation_many"},
            "items": {"type": "relation_many"},
            "parent": {"type": "relation"},
            "contexts": {"type": "relation_many"},
        },
    )
    source["relations"] = {
        "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"},
        "group": {"kind": "many_to_one", "sourceField": "group", "target": "Group"},
        "project": {
            "kind": "many_to_one",
            "sourceField": "project",
            "target": "RelationProject",
            "targetField": "tasks",
        },
        "detail": {
            "kind": "one_to_one",
            "sourceField": "detail",
            "target": "RelationDetail",
        },
        "tags": {
            "kind": "many_to_many",
            "sourceField": "tags",
            "target": "RelationTag",
            "targetField": "tasks",
        },
        "items": {
            "kind": "one_to_many",
            "sourceField": "items",
            "target": "RelationItem",
            "targetField": "task",
        },
        "parent": {
            "kind": "polymorphic_to_one",
            "sourceField": "parent",
            "inverseGeneration": parent_inverse,
            "allowedTargets": ["RelationProject", "RelationTag"],
        },
        "contexts": {
            "kind": "polymorphic_to_many",
            "sourceField": "contexts",
            "allowedTargets": ["RelationProject", "RelationTag"],
        },
    }
    source["access"] = {"ownerField": "owner", "groupField": "group"}
    return [
        source,
        plain("RelationProject", {"tasks": {"type": "relation_many"}}),
        plain("RelationDetail"),
        plain("RelationTag", {"tasks": {"type": "relation_many"}}),
        plain("RelationItem", {"task": {"type": "relation"}}),
    ]


async def prepare_test_records(
    client: httpx.AsyncClient, harness: IdentityHarness, *, parent_inverse: str = "auto"
) -> Case:
    case = await setup_access_scenario(client, harness)
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(
            connection,
            [
                parse_definition(item)
                for item in _documents(parent_inverse=parent_inverse)
            ],
        )
    return case


async def create_test_record(
    client: httpx.AsyncClient,
    case: Case,
    key: str = SOURCE,
    *,
    member: bool = False,
    **values: object,
) -> RecordDocument:
    headers = case.member_headers if member else case.admin_headers
    metadata = await client.get(f"/api/metadata/objects/{key}", headers=headers)
    assert metadata.status_code == HTTPStatus.OK, metadata.text
    response = await client.post(
        f"/api/records/{key}",
        headers=headers,
        json={
            "modelRevision": metadata.json()["modelRevision"],
            "values": {"name": "Record", **values},
        },
    )
    assert response.status_code == HTTPStatus.CREATED, response.text
    return cast("RecordDocument", response.json())


def _ref(record: RecordLink) -> dict[str, str]:
    return {"objectKey": record["objectKey"], "recordId": record["id"]}


@dataclass(frozen=True, slots=True)
class RelationTestMutation:
    target: RecordLink | None = None
    op: str = "link"
    reverse: bool = False
    member: bool = False


@dataclass(frozen=True, slots=True)
class RelationTestQuery:
    reverse: bool = False
    related_object: str | None = None
    member: bool = False
    query: dict[str, object] | None = None


async def change_test_record(
    client: httpx.AsyncClient,
    case: Case,
    key: str,
    anchor: RecordDocument,
    mutation: RelationTestMutation | None = None,
) -> httpx.Response:
    mutation = mutation if mutation is not None else RelationTestMutation()
    target, op, reverse, member = (
        mutation.target,
        mutation.op,
        mutation.reverse,
        mutation.member,
    )
    return await client.post(
        f"/api/relations/{SOURCE}/{key}/{op}",
        headers=case.member_headers if member else case.admin_headers,
        json={
            "anchor": _ref(anchor),
            "target": None if target is None else _ref(target),
            "expectedVersion": anchor["version"],
            "modelRevision": anchor["modelRevision"],
            "direction": "reverse" if reverse else "forward",
        },
    )


async def _related(
    client: httpx.AsyncClient,
    case: Case,
    key: str,
    anchor: RecordLink,
    query_options: RelationTestQuery | None = None,
) -> httpx.Response:
    query_options = query_options if query_options is not None else RelationTestQuery()
    reverse, related_object = query_options.reverse, query_options.related_object
    member, query = query_options.member, query_options.query
    return await client.post(
        f"/api/relations/{SOURCE}/{key}/query",
        headers=case.member_headers if member else case.admin_headers,
        json={
            "anchor": _ref(anchor),
            "direction": "reverse" if reverse else "forward",
            "relatedObject": related_object,
            "query": query or {},
        },
    )


async def _current(client: httpx.AsyncClient, record: RecordLink) -> RecordDocument:
    response = await client.get(f"/api/records/{record['objectKey']}/{record['id']}")
    assert response.status_code == HTTPStatus.OK, response.text
    return cast("RecordDocument", response.json())


async def _grant(
    harness: IdentityHarness,
    case: Case,
    scope: PermissionScope = "own",
    *,
    assign: bool = False,
) -> None:
    rules = [Permission(SOURCE, "create", "all")]
    rules.extend(
        Permission(SOURCE, action, scope)
        for action in ("read", "update", "archive", "restore", "relate")
    )
    rules.extend(
        Permission(key, action, "all")
        for key in ("RelationProject", "RelationTag", "RelationItem", "RelationDetail")
        for action in ("read", "update", "relate")
    )
    rules.extend(Permission(key, "read", "all") for key in ("User", "Group"))
    if assign:
        rules.append(Permission(SOURCE, "assign", "all"))
    await permission_rules(harness, case, *rules)
    await assign_test_role(harness, case)


def test_required_relation_is_atomic_and_enforced_below_http() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        documents = _documents()
        source = _mapping(documents[0])
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        fields["project"]["required"] = True
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection, [parse_definition(item) for item in documents]
            )
        project = await create_test_record(client, case, "RelationProject")
        metadata = await client.get(
            f"/api/metadata/objects/{SOURCE}", headers=case.admin_headers
        )
        model_revision = metadata.json()["modelRevision"]
        path = f"/api/records/{SOURCE}"

        missing = await client.post(
            path,
            headers=case.admin_headers,
            json={"modelRevision": model_revision, "values": {"name": "Missing"}},
        )
        assert missing.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        invalid = await client.post(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": model_revision,
                "values": {"name": "Rollback", "project": str(uuid4())},
            },
        )
        assert invalid.status_code == HTTPStatus.NOT_FOUND
        assert (
            await client.post(path + "/query", headers=case.admin_headers, json={})
        ).json()["total"] == 0

        created = await client.post(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": model_revision,
                "values": {"name": "Atomic", "project": project["id"]},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        related = await _related(
            client,
            case,
            "project",
            cast("RecordDocument", created.json()),
        )
        assert [item["id"] for item in related.json()["items"]] == [project["id"]]

        writer = await harness.container.get(RecordWriter)
        with pytest.raises(IntegrityError):
            await writer.create(SOURCE, {"name": "Persistence bypass"})

    run_http_scenario(scenario)


def test_many_to_one_and_reverse_use_one_edge_and_bump_both_endpoints() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task = await create_test_record(client, case)
        project = await create_test_record(client, case, "RelationProject")
        result = await change_test_record(
            client, case, "project", task, RelationTestMutation(project)
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json()["version"] == task["version"] + 1
        assert (await _current(client, project))["version"] == project["version"] + 1
        forward = await _related(client, case, "project", task)
        reverse = await _related(
            client, case, "project", project, RelationTestQuery(reverse=True)
        )
        assert [item["id"] for item in forward.json()["items"]] == [project["id"]]
        assert [item["id"] for item in reverse.json()["items"]] == [task["id"]]

    run_http_scenario(scenario)


def test_one_to_one_occupied_target_is_not_silently_reassigned() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        first, second = (
            await create_test_record(client, case),
            await create_test_record(client, case),
        )
        detail = await create_test_record(client, case, "RelationDetail")
        assert (
            await change_test_record(
                client, case, "detail", first, RelationTestMutation(detail)
            )
        ).status_code == HTTPStatus.OK
        denied = await change_test_record(
            client, case, "detail", second, RelationTestMutation(detail)
        )
        assert denied.status_code == HTTPStatus.CONFLICT, denied.text
        assert (await _related(client, case, "detail", first)).json()["total"] == 1
        assert (await _related(client, case, "detail", second)).json()["total"] == 0
        assert (await _current(client, second))["version"] == second["version"]

    run_http_scenario(scenario)


@pytest.mark.parametrize(
    ("key", "target_object", "target_version_delta"),
    [("detail", "RelationDetail", 0), ("items", "RelationItem", 1)],
)
def test_two_sources_racing_for_one_exclusive_target_keep_one_edge(
    key: str, target_object: str, target_version_delta: int
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        anchors = [await create_test_record(client, case) for _ in range(2)]
        target = await create_test_record(client, case, target_object)
        responses = await asyncio.gather(
            *(
                change_test_record(
                    client, case, key, anchor, RelationTestMutation(target)
                )
                for anchor in anchors
            )
        )
        assert sorted(response.status_code for response in responses) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ]
        winners: list[str] = []
        for anchor, response in zip(anchors, responses, strict=True):
            won = response.status_code == HTTPStatus.OK
            page = (await _related(client, case, key, anchor)).json()
            assert page["total"] == int(won)
            assert (await _current(client, anchor))["version"] == anchor[
                "version"
            ] + int(won)
            if won:
                winners.append(anchor["id"])
                assert [item["id"] for item in page["items"]] == [target["id"]]
        reverse = await _related(
            client, case, key, target, RelationTestQuery(reverse=True)
        )
        assert [item["id"] for item in reverse.json()["items"]] == winners
        # Detail has no declared reverse field; Item.task is a changed value.
        assert (await _current(client, target))["version"] == (
            target["version"] + target_version_delta
        )

    run_http_scenario(scenario)


def test_one_to_many_rejects_stealing_and_reverse_set_is_explicit() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        first, second = (
            await create_test_record(client, case),
            await create_test_record(client, case),
        )
        item = await create_test_record(client, case, "RelationItem")
        assert (
            await change_test_record(
                client, case, "items", first, RelationTestMutation(item)
            )
        ).status_code == HTTPStatus.OK
        assert (
            await change_test_record(
                client, case, "items", second, RelationTestMutation(item)
            )
        ).status_code == HTTPStatus.CONFLICT
        current = await _current(client, item)
        assert (
            await change_test_record(
                client,
                case,
                "items",
                current,
                RelationTestMutation(second, reverse=True, op="set"),
            )
        ).status_code == HTTPStatus.OK
        assert (await _related(client, case, "items", first)).json()["total"] == 0
        assert (await _related(client, case, "items", second)).json()["total"] == 1

    run_http_scenario(scenario)


def test_many_to_many_link_unlink_and_noop_version() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task, tag = (
            await create_test_record(client, case),
            await create_test_record(client, case, "RelationTag"),
        )
        linked = await change_test_record(
            client, case, "tags", task, RelationTestMutation(tag)
        )
        assert linked.status_code == HTTPStatus.OK
        task["version"] = linked.json()["version"]
        again = await change_test_record(
            client, case, "tags", task, RelationTestMutation(tag)
        )
        assert again.status_code == HTTPStatus.OK
        assert not again.json()["changed"]
        assert again.json()["version"] == task["version"]
        tag = await _current(client, tag)
        unlinked = await change_test_record(
            client,
            case,
            "tags",
            tag,
            RelationTestMutation(task, reverse=True, op="unlink"),
        )
        assert unlinked.status_code == HTTPStatus.OK, unlinked.text
        assert (await _related(client, case, "tags", task)).json()["total"] == 0

    run_http_scenario(scenario)


def test_polymorphic_target_allowlist_and_reverse_reads() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task = await create_test_record(client, case)
        project = await create_test_record(client, case, "RelationProject")
        invalid = await create_test_record(client, case, "RelationItem")
        assert (
            await change_test_record(
                client, case, "parent", task, RelationTestMutation(invalid, op="set")
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        result = await change_test_record(
            client, case, "parent", task, RelationTestMutation(project, op="set")
        )
        assert result.status_code == HTTPStatus.OK, result.text
        forward = await _related(
            client,
            case,
            "parent",
            task,
            RelationTestQuery(related_object="RelationProject"),
        )
        reverse = await _related(
            client, case, "parent", project, RelationTestQuery(reverse=True)
        )
        assert forward.json()["items"][0]["id"] == project["id"]
        assert reverse.json()["items"][0]["id"] == task["id"]
        assert (
            await _related(client, case, "parent", task)
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    run_http_scenario(scenario)


def test_polymorphic_many_stores_and_removes_independent_typed_edges() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task = await create_test_record(client, case)
        project = await create_test_record(client, case, "RelationProject")
        tag = await create_test_record(client, case, "RelationTag")
        for target in (project, tag):
            result = await change_test_record(
                client, case, "contexts", task, RelationTestMutation(target)
            )
            assert result.status_code == HTTPStatus.OK, result.text
            task["version"] = result.json()["version"]
        for target in (project, tag):
            reverse = await _related(
                client, case, "contexts", target, RelationTestQuery(reverse=True)
            )
            assert reverse.status_code == HTTPStatus.OK, reverse.text
            assert [row["id"] for row in reverse.json()["items"]] == [task["id"]]
        unlinked = await change_test_record(
            client, case, "contexts", task, RelationTestMutation(project, op="unlink")
        )
        assert unlinked.status_code == HTTPStatus.OK, unlinked.text
        for target, expected_total in ((project, 0), (tag, 1)):
            forward = await _related(
                client,
                case,
                "contexts",
                task,
                RelationTestQuery(related_object=target["objectKey"]),
            )
            assert forward.status_code == HTTPStatus.OK, forward.text
            assert forward.json()["total"] == expected_total

    run_http_scenario(scenario)


def test_stale_relation_version_fails_even_for_duplicate_link() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task, tag = (
            await create_test_record(client, case),
            await create_test_record(client, case, "RelationTag"),
        )
        assert (
            await change_test_record(
                client, case, "tags", task, RelationTestMutation(tag)
            )
        ).status_code == HTTPStatus.OK
        assert (
            await change_test_record(
                client, case, "tags", task, RelationTestMutation(tag)
            )
        ).status_code == HTTPStatus.CONFLICT

    run_http_scenario(scenario)


def test_relation_changes_roll_back_with_outer_uow() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task, tag = (
            await create_test_record(client, case),
            await create_test_record(client, case, "RelationTag"),
        )
        relations = await harness.container.get(AuthorizedRelations)
        uow = await harness.container.get(IUnitOfWork)

        async def fail() -> None:
            await relations.mutate(
                case.admin_id,
                RelationRequest(
                    RelationAddress(
                        SOURCE,
                        "tags",
                        RecordReference(SOURCE, UUID(task["id"])),
                        reverse=False,
                    ),
                    task["version"],
                    str(task["modelRevision"]),
                    "link",
                    RecordReference("RelationTag", UUID(tag["id"])),
                ),
            )
            error_message = "deliberate rollback"
            raise RuntimeError(error_message)

        with pytest.raises(RuntimeError, match="deliberate rollback"):
            await uow.execute(fail)
        assert (await _related(client, case, "tags", task)).json()["total"] == 0
        assert (await _current(client, task))["version"] == task["version"]
        assert (await _current(client, tag))["version"] == tag["version"]

    run_http_scenario(scenario)


def test_archived_targets_are_not_returned_and_edges_survive_restore() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task, tag = (
            await create_test_record(client, case),
            await create_test_record(client, case, "RelationTag"),
        )
        await change_test_record(client, case, "tags", task, RelationTestMutation(tag))
        tag = await _current(client, tag)
        path = f"/api/records/RelationTag/{tag['id']}"
        archived = await client.post(
            path + "/archive",
            headers=case.admin_headers,
            json={
                "expectedVersion": tag["version"],
                "modelRevision": tag["modelRevision"],
            },
        )
        assert archived.status_code == HTTPStatus.OK
        assert (await _related(client, case, "tags", task)).json()["total"] == 0
        restored = await client.post(
            path + "/restore",
            headers=case.admin_headers,
            json={
                "expectedVersion": archived.json()["version"],
                "modelRevision": archived.json()["modelRevision"],
            },
        )
        assert restored.status_code == HTTPStatus.OK
        assert (await _related(client, case, "tags", task)).json()["total"] == 1

    run_http_scenario(scenario)


def test_own_create_and_row_predicates_apply_before_count_and_pagination() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await _grant(harness, case)
        for index in range(3):
            await create_test_record(client, case, priority=index)
        owned = await create_test_record(client, case, member=True, priority=10)
        assert owned["version"] == 1
        response = await client.post(
            f"/api/records/{SOURCE}/query",
            headers=case.member_headers,
            json={"limit": 1, "sortField": "priority"},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["total"] == 1
        assert response.json()["items"][0]["id"] == owned["id"]
        counted = await client.post(
            f"/api/records/{SOURCE}/count", headers=case.member_headers, json={}
        )
        assert counted.json() == {"count": 1}

    run_http_scenario(scenario)


def test_non_owner_get_update_archive_and_restore_fail_without_changes() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await _grant(harness, case)
        foreign = await create_test_record(client, case)
        path = f"/api/records/{SOURCE}/{foreign['id']}"
        assert (
            await client.get(path, headers=case.member_headers)
        ).status_code == HTTPStatus.NOT_FOUND
        assert (
            await client.patch(
                path,
                headers=case.member_headers,
                json={
                    "expectedVersion": 1,
                    "modelRevision": foreign["modelRevision"],
                    "values": {"name": "No"},
                },
            )
        ).status_code == HTTPStatus.NOT_FOUND
        assert (
            await client.post(
                path + "/archive",
                headers=case.member_headers,
                json={
                    "expectedVersion": 1,
                    "modelRevision": foreign["modelRevision"],
                },
            )
        ).status_code == HTTPStatus.NOT_FOUND
        archived = await client.post(
            path + "/archive",
            headers=case.admin_headers,
            json={
                "expectedVersion": 1,
                "modelRevision": foreign["modelRevision"],
            },
        )
        assert archived.status_code == HTTPStatus.OK
        assert (
            await client.post(
                path + "/restore",
                headers=case.member_headers,
                json={
                    "expectedVersion": archived.json()["version"],
                    "modelRevision": archived.json()["modelRevision"],
                },
            )
        ).status_code == HTTPStatus.NOT_FOUND

    run_http_scenario(scenario)


def test_group_membership_and_disable_take_effect_in_same_session() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await _grant(harness, case, scope="group")
        task = await create_test_record(client, case)
        group: RecordLink = {"objectKey": "Group", "id": str(case.group_id)}
        assigned = await change_test_record(
            client, case, "group", task, RelationTestMutation(group, op="set")
        )
        assert assigned.status_code == HTTPStatus.OK
        path = f"/api/records/{SOURCE}/{task['id']}"
        assert (
            await client.get(path, headers=case.member_headers)
        ).status_code == HTTPStatus.NOT_FOUND
        bindings = await harness.container.get(AccessBindings)
        await bindings.set(
            case.admin_id,
            BindingChange(
                "group_member",
                case.group_id,
                case.member_id,
                await current_policy_revision(harness),
                enabled=True,
            ),
        )
        assert (
            await client.get(path, headers=case.member_headers)
        ).status_code == HTTPStatus.OK
        catalogue = await harness.container.get(AccessCatalogue)
        state = await catalogue.get(case.admin_id, "Group", case.group_id)
        await catalogue.set_disabled(
            case.admin_id, "Group", case.group_id, state.version, disabled=True
        )
        assert (
            await client.get(path, headers=case.member_headers)
        ).status_code == HTTPStatus.NOT_FOUND

    run_http_scenario(scenario)


def test_owner_transfer_requires_assign_and_does_not_return_hidden_values() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await _grant(harness, case)
        task = await create_test_record(client, case, member=True)
        admin: RecordLink = {"objectKey": "User", "id": str(case.admin_id)}
        assert (
            await change_test_record(
                client,
                case,
                "owner",
                task,
                RelationTestMutation(admin, op="set", member=True),
            )
        ).status_code == HTTPStatus.FORBIDDEN
        await _grant(harness, case, assign=True)
        response = await change_test_record(
            client,
            case,
            "owner",
            task,
            RelationTestMutation(admin, op="set", member=True),
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert "values" not in response.json()
        assert (
            await client.get(
                f"/api/records/{SOURCE}/{task['id']}", headers=case.member_headers
            )
        ).status_code == HTTPStatus.NOT_FOUND

    run_http_scenario(scenario)


def test_reverse_relation_query_preserves_restricted_labels() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await _grant(harness, case)
        project = await create_test_record(client, case, "RelationProject")
        foreign = await create_test_record(client, case)
        own = await create_test_record(client, case, member=True)
        assert (
            await change_test_record(
                client, case, "project", foreign, RelationTestMutation(project)
            )
        ).status_code == HTTPStatus.OK
        assert (
            await change_test_record(
                client, case, "project", own, RelationTestMutation(project)
            )
        ).status_code == HTTPStatus.OK
        response = await _related(
            client,
            case,
            "project",
            project,
            RelationTestQuery(reverse=True, member=True),
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["total"] == len((own, foreign))
        rows = {row["id"]: row for row in response.json()["items"]}
        assert rows[own["id"]]["values"] == own["values"]
        assert rows[foreign["id"]]["values"] == {}
        assert rows[foreign["id"]]["referenceReadable"] is False

    run_http_scenario(scenario)


def test_relation_field_denial_is_independent_for_each_endpoint() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await _grant(harness, case)
        task, tag = (
            await create_test_record(client, case, member=True),
            await create_test_record(client, case, "RelationTag"),
        )
        await change_test_record(client, case, "tags", task, RelationTestMutation(tag))
        await permission_rules(
            harness,
            case,
            Permission(SOURCE, "read", "own"),
            Permission(SOURCE, "read", "denied", "tags"),
            Permission("RelationTag", "read", "all"),
        )
        assert (
            await _related(client, case, "tags", task, RelationTestQuery(member=True))
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await _related(
                client, case, "tags", tag, RelationTestQuery(reverse=True, member=True)
            )
        ).status_code == HTTPStatus.OK
        meta = await client.get(
            f"/api/metadata/objects/{SOURCE}", headers=case.member_headers
        )
        assert meta.status_code == HTTPStatus.OK
        assert all(field["key"] != "tags" for field in meta.json()["fields"])

    run_http_scenario(scenario)


def test_generic_scalar_patch_cannot_bypass_ownership_commands() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await _grant(harness, case)
        task = await create_test_record(client, case, member=True)
        response = await client.patch(
            f"/api/records/{SOURCE}/{task['id']}",
            headers=case.member_headers,
            json={
                "expectedVersion": task["version"],
                "modelRevision": task["modelRevision"],
                "values": {"name": "Must rollback", "owner": str(case.admin_id)},
            },
        )
        assert response.status_code == HTTPStatus.FORBIDDEN, response.text
        unchanged = await _current(client, task)
        assert unchanged["version"] == task["version"]
        assert unchanged["values"]["name"] == task["values"]["name"]

    run_http_scenario(scenario)


def test_reapply_metadata_preserves_relations_and_all_ids() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task, tag = (
            await create_test_record(client, case),
            await create_test_record(client, case, "RelationTag"),
        )
        await change_test_record(client, case, "tags", task, RelationTestMutation(tag))
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            registry = await harness.container.get(Registry)
            before = await registry.get(connection, SOURCE)
            await applier.apply_definitions(
                connection, [parse_definition(item) for item in _documents()]
            )
            after = await registry.get(connection, SOURCE)
            assert before.id == after.id
            assert {item.key: item.id for item in before.fields} == {
                item.key: item.id for item in after.fields
            }
        assert (await _related(client, case, "tags", task)).json()["total"] == 1

    run_http_scenario(scenario)


def test_relation_preflight_batches_catalog_reads() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        await prepare_test_records(client, harness)
        reads = 0

        def count_catalog_reads(
            _connection: Connection, _cursor: object, statement: str, *_: object
        ) -> None:
            nonlocal reads
            if "pg_catalog." in statement:
                reads += 1

        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            graph = RelationGraph(await registry.all(connection))
            sync_connection = connection.sync_connection
            event.listen(sync_connection, "before_cursor_execute", count_catalog_reads)
            try:
                await connection.run_sync(validate_relation_changes, graph, graph)
            finally:
                event.remove(
                    sync_connection, "before_cursor_execute", count_catalog_reads
                )
        assert 0 < reads < len(graph.declared())

    run_http_scenario(scenario)


def test_relation_preflight_rejects_missing_polymorphic_allowlist() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        await prepare_test_records(client, harness)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            graph = RelationGraph(await registry.all(connection))
            table = relation_table(graph.get(SOURCE, "parent"))
            allowlist = next(
                item for item in table.constraints if isinstance(item, CheckConstraint)
            )
            await connection.execute(DropConstraint(allowlist))
            with pytest.raises(DefinitionError, match="missing its target allowlist"):
                await connection.run_sync(validate_relation_changes, graph, graph)

    run_http_scenario(scenario)


def test_incompatible_relation_change_rolls_back_entire_schema_batch() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        await prepare_test_records(client, harness)
        documents = _documents()
        _mapping(_mapping(documents[0]["relations"])["detail"])["kind"] = "many_to_one"
        applier = await harness.container.get(SchemaApplier)
        with pytest.raises(DefinitionError):
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection, [parse_definition(item) for item in documents]
                )
        async with harness.database.engine.connect() as connection:
            registry = await harness.container.get(Registry)
            definition = await registry.get(connection, SOURCE)
            assert (
                next(item for item in definition.relations if item.key == "detail").kind
                == "one_to_one"
            )

    run_http_scenario(scenario)


def test_database_rejects_wrong_polymorphic_type_and_static_orphan() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task, item = (
            await create_test_record(client, case),
            await create_test_record(client, case, "RelationItem"),
        )
        async with harness.database.engine.connect() as connection:
            registry = await harness.container.get(Registry)
            graph = RelationGraph(await registry.all(connection))
            parent = relation_table(graph.get(SOURCE, "parent"))
            item_def = await registry.get(connection, "RelationItem")
        with pytest.raises(IntegrityError):
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    parent.insert().values(
                        source_id=UUID(task["id"]),
                        target_id=UUID(item["id"]),
                        target_object_id=item_def.id,
                    )
                )
        static = relation_table(graph.get(SOURCE, "detail"))
        with pytest.raises(IntegrityError):
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    static.insert().values(
                        source_id=UUID(task["id"]), target_id=UUID(item["id"])
                    )
                )
        assert (await _related(client, case, "detail", task)).json()["total"] == 0

    run_http_scenario(scenario)


def test_concurrent_relation_writes_with_one_source_version_have_one_winner() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task = await create_test_record(client, case)
        one, two = (
            await create_test_record(client, case, "RelationTag"),
            await create_test_record(client, case, "RelationTag"),
        )
        responses = await asyncio.gather(
            change_test_record(client, case, "tags", task, RelationTestMutation(one)),
            change_test_record(client, case, "tags", task, RelationTestMutation(two)),
        )
        assert sorted(response.status_code for response in responses) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ]
        assert (await _related(client, case, "tags", task)).json()["total"] == 1

    run_http_scenario(scenario)


def test_relation_http_requires_authenticated_session_and_csrf() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        task = await create_test_record(client, case)
        response = await client.post(
            f"/api/relations/{SOURCE}/parent/set",
            json={
                "anchor": _ref(task),
                "expectedVersion": 1,
                "modelRevision": task["modelRevision"],
            },
        )
        assert response.status_code == HTTPStatus.FORBIDDEN
        client.cookies.clear()
        response = await client.post(
            f"/api/relations/{SOURCE}/parent/query",
            json={"anchor": _ref(task), "relatedObject": "RelationTag"},
        )
        assert response.status_code == HTTPStatus.UNAUTHORIZED

    run_http_scenario(scenario)


def test_self_relation_bumps_one_record_once_and_keeps_inverse_read() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        raw: dict[str, object] = {
            "formatVersion": 2,
            "key": "SelfNode",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "children": {"type": "relation_many"},
                "parents": {"type": "relation_many"},
            },
            "relations": {
                "links": {
                    "kind": "many_to_many",
                    "sourceField": "children",
                    "target": "SelfNode",
                    "targetField": "parents",
                }
            },
        }
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(raw)])
        node = await create_test_record(client, case, "SelfNode")
        response = await client.post(
            "/api/relations/SelfNode/links/link",
            headers=case.admin_headers,
            json={
                "anchor": _ref(node),
                "target": _ref(node),
                "expectedVersion": node["version"],
                "modelRevision": node["modelRevision"],
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["version"] == node["version"] + 1
        current = await _current(client, node)
        for direction in ("forward", "reverse"):
            query = await client.post(
                "/api/relations/SelfNode/links/query",
                headers=case.admin_headers,
                json={"anchor": _ref(current), "direction": direction},
            )
            assert query.status_code == HTTPStatus.OK, query.text
            assert [item["id"] for item in query.json()["items"]] == [node["id"]]
        duplicate = await client.post(
            "/api/relations/SelfNode/links/link",
            headers=case.admin_headers,
            json={
                "anchor": _ref(current),
                "target": _ref(current),
                "expectedVersion": current["version"],
                "modelRevision": current["modelRevision"],
            },
        )
        assert duplicate.status_code == HTTPStatus.OK
        assert duplicate.json()["version"] == current["version"]
        assert duplicate.json()["changed"] is False

    run_http_scenario(scenario)


def test_access_schema_verification_preserves_rules_bindings_and_revision() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("AccessExample", "read", "all"),
            Permission("AccessExample", "update", "all", "name"),
        )
        await assign_test_role(harness, case)
        record = await create_test_record(client, case, "AccessExample")
        expected_revision = await current_policy_revision(harness)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            assert not await AccessSchema.install(connection, registry)
        async with harness.database.engine.connect() as connection:
            revision = await connection.exec_driver_sql(
                "SELECT schema_revision FROM mp_access_schema"
            )
            expected_schema_revision = ACCESS_SCHEMA_REVISION
            assert revision.scalar_one() == expected_schema_revision
        assert await current_policy_revision(harness) == expected_revision
        result = await client.get(
            f"/api/records/AccessExample/{record['id']}", headers=case.member_headers
        )
        assert result.status_code == HTTPStatus.OK, result.text
        async with harness.database.engine.begin() as connection:
            assert await AccessSchema.install(connection, registry) is False

    run_http_scenario(scenario)


def test_readable_relation_keeps_label_when_target_object_is_denied() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await _grant(harness, case)
        task = await create_test_record(client, case, member=True)
        tag = await create_test_record(client, case, "RelationTag")
        await change_test_record(client, case, "tags", task, RelationTestMutation(tag))
        await permission_rules(harness, case, Permission(SOURCE, "read", "own"))
        response = await _related(
            client, case, "tags", task, RelationTestQuery(member=True)
        )
        assert response.status_code == HTTPStatus.OK, response.text
        item = response.json()["items"][0]
        assert item["id"] == tag["id"]
        assert item["referenceLabel"] == tag["values"]["name"]
        assert item["referenceReadable"] is False
        assert item["values"] == {}
        target = await client.get(
            f"/api/records/RelationTag/{tag['id']}", headers=case.member_headers
        )
        assert target.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


@pytest.mark.parametrize("scope", ["own", "group"])
def test_create_scope_checks_final_relations_and_rolls_back(
    scope: PermissionScope,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await permission_rules(
            harness,
            case,
            Permission(SOURCE, "read", "all"),
            Permission(SOURCE, "create", scope),
            Permission(SOURCE, "assign", "all"),
            Permission("User", "read", "all"),
            Permission("Group", "read", "all"),
        )
        await assign_test_role(harness, case)
        owned = await create_test_record(client, case, member=True)
        assert owned["version"] == 1
        metadata = await client.get(
            f"/api/metadata/objects/{SOURCE}", headers=case.member_headers
        )
        denied = await client.post(
            f"/api/records/{SOURCE}",
            headers=case.member_headers,
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "values": {
                    "name": "Forbidden candidate",
                    "owner": str(case.admin_id),
                    "group": str(case.group_id),
                },
            },
        )
        assert denied.status_code == HTTPStatus.NOT_FOUND, denied.text
        # Query through a new HTTP transaction: neither the scalar row nor its
        # initialized owner/group relations can survive a denied final candidate.
        all_records = await client.post(
            f"/api/records/{SOURCE}/query", headers=case.admin_headers, json={}
        )
        assert all_records.json()["total"] == 1
        assert all_records.json()["items"][0]["id"] == owned["id"]

    run_http_scenario(scenario)


@pytest.mark.parametrize("field", ["owner", "group"])
def test_explicit_assignment_requires_grant_in_create_patch_and_relation(
    field: str,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        target_id = case.admin_id if field == "owner" else case.group_id
        target: RecordLink = {
            "objectKey": "User" if field == "owner" else "Group",
            "id": str(target_id),
        }
        await _grant(harness, case, scope="all")
        task = await create_test_record(client, case, member=True)
        before = await _current(client, task)
        path = f"/api/records/{SOURCE}"
        values = {"name": "Explicit assignment", field: str(target_id)}
        denied_create = await client.post(
            path,
            headers=case.member_headers,
            json={"modelRevision": task["modelRevision"], "values": values},
        )
        denied_patch = await client.patch(
            f"{path}/{task['id']}",
            headers=case.member_headers,
            json={
                "modelRevision": task["modelRevision"],
                "expectedVersion": task["version"],
                "values": {field: str(target_id)},
            },
        )
        denied_direct = await change_test_record(
            client,
            case,
            field,
            task,
            RelationTestMutation(target, op="set", member=True),
        )
        assert all(
            result.status_code == HTTPStatus.FORBIDDEN
            for result in (denied_create, denied_patch, denied_direct)
        )
        assert await _current(client, task) == before
        assert (
            await client.post(path + "/query", headers=case.admin_headers, json={})
        ).json()["total"] == 1
        await _grant(harness, case, scope="all", assign=True)
        created = await create_test_record(
            client, case, member=True, **{field: str(target_id)}
        )
        assert created["id"] != task["id"]
        patched = await client.patch(
            f"{path}/{task['id']}",
            headers=case.member_headers,
            json={
                "modelRevision": task["modelRevision"],
                "expectedVersion": task["version"],
                "values": {field: str(target_id)},
            },
        )
        assert patched.status_code == HTTPStatus.OK, patched.text
        fresh = await create_test_record(client, case, member=True)
        changed = await change_test_record(
            client,
            case,
            field,
            fresh,
            RelationTestMutation(target, op="set", member=True),
        )
        assert changed.status_code == HTTPStatus.OK, changed.text

    run_http_scenario(scenario)


def test_group_create_accepts_membership_and_replay_rechecks_narrowed_scope() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await permission_rules(
            harness,
            case,
            Permission(SOURCE, "read", "all"),
            Permission(SOURCE, "create", "group"),
            Permission(SOURCE, "assign", "all"),
            Permission("User", "read", "all"),
            Permission("Group", "read", "all"),
        )
        await assign_test_role(harness, case)
        bindings = await harness.container.get(AccessBindings)
        await bindings.set(
            case.admin_id,
            BindingChange(
                "group_member",
                case.group_id,
                case.member_id,
                await current_policy_revision(harness),
                enabled=True,
            ),
        )
        metadata = await client.get(
            f"/api/metadata/objects/{SOURCE}", headers=case.member_headers
        )
        body = {
            "modelRevision": metadata.json()["modelRevision"],
            "values": {
                "name": "Group candidate",
                "owner": str(case.admin_id),
                "group": str(case.group_id),
            },
        }
        headers = case.member_headers | {"Idempotency-Key": replay_key("group-create")}
        path = f"/api/records/{SOURCE}"
        created = await client.post(path, headers=headers, json=body)
        assert created.status_code == HTTPStatus.CREATED, created.text
        await permission_rules(
            harness,
            case,
            Permission(SOURCE, "read", "all"),
            Permission(SOURCE, "create", "own"),
            Permission(SOURCE, "assign", "all"),
            Permission("User", "read", "all"),
            Permission("Group", "read", "all"),
        )
        replay = await client.post(path, headers=headers, json=body)
        # A changed policy invalidates the replay identity before returning its
        # saved record, including when the narrower scope now hides that row.
        assert replay.status_code == HTTPStatus.CONFLICT, replay.text
        assert replay.json()["error"]["code"] == "CONFLICT"
        assert (
            await client.post(path + "/query", headers=case.admin_headers, json={})
        ).json()["total"] == 1

    run_http_scenario(scenario)
