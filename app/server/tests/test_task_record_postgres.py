"""Factory Task uses ordinary record HTTP, ACL and schema publication."""

from __future__ import annotations

import asyncio
import json
from http import HTTPStatus
from importlib.metadata import version
from pathlib import Path
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.bootstrap import system_resources
from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.models import Permission
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.deployment import DeploymentSchema
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.registry import Registry
from mp_crm.records.removals import SchemaRemovals
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from mp_crm.records.models import ObjectDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("previous", ["1.7.3", "1.8.0"])
def test_upgrade_from_factory_without_task(
    monkeypatch: pytest.MonkeyPatch, previous: str
) -> None:
    load_definitions = system_resources.load_definitions

    def legacy(_directory: Path) -> list[ObjectDefinition]:
        # Last shipped identity-only catalogue before Task (acedd021^).
        return load_definitions(Path(__file__).parent / "fixtures" / "pre_task_factory")

    monkeypatch.setattr(system_resources, "load_definitions", legacy)

    async def scenario(harness: IdentityHarness) -> None:
        registry = await harness.container.get(Registry)
        identity = await harness.container.get(IdentitySchema)
        await DeploymentSchema(harness.database.engine, identity, registry).migrate(
            previous
        )
        async with harness.database.engine.connect() as connection:
            user_before = await registry.get(connection, "User")
        monkeypatch.setattr(system_resources, "load_definitions", load_definitions)
        container = create_container(harness.settings)
        try:
            upgraded = DeploymentSchema(
                harness.database.engine,
                await container.get(IdentitySchema),
                await container.get(Registry),
            )
            if previous == "1.8.0":
                with pytest.raises(
                    IdentitySchemaError, match="factory schema contract"
                ):
                    await upgraded.migrate("1.8.0")
                planned = await upgraded.plan("1.8.0", refresh_local_factory=True)
                assert "record_Task" in planned.created_tables
            assert await upgraded.migrate(
                "1.8.0", refresh_local_factory=previous == "1.8.0"
            ) == (previous == "1.7.3")
            async with harness.database.engine.connect() as connection:
                task = await registry.get(connection, "Task")
                assert task.persistence == "physical"
                assert (await registry.get(connection, "User")).id == user_before.id
            assert not await upgraded.migrate("1.8.0")
        finally:
            await container.close()

    run_identity_scenario(scenario, fresh_install=True)


def test_task_markdown_upgrade_preserves_legacy_description(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    load_definitions = system_resources.load_definitions

    def legacy_task(item: ObjectDefinition) -> ObjectDefinition:
        raw = cast("dict[str, object]", json.loads(item.snapshot))
        fields = cast("dict[str, dict[str, object]]", raw["fields"])
        del fields["descriptionMarkdown"]
        fields["description"] = {"type": "rich_text"}
        return parse_definition(raw)

    def legacy(directory: Path) -> tuple[ObjectDefinition, ...]:
        return tuple(
            legacy_task(item) if item.key == "Task" else item
            for item in load_definitions(directory)
        )

    monkeypatch.setattr(system_resources, "load_definitions", legacy)

    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        old_value = {
            "type": "doc",
            "content": [
                {
                    "type": "paragraph",
                    "content": [{"type": "text", "text": "Old notes"}],
                }
            ],
        }
        task = await records.create("Task", name="Rehearsal", description=old_value)
        monkeypatch.setattr(system_resources, "load_definitions", load_definitions)
        container = create_container(harness.settings)
        try:
            await DeploymentSchema(
                harness.database.engine,
                await container.get(IdentitySchema),
                await container.get(Registry),
            ).migrate(version("mp-crm-server"), refresh_local_factory=True)
        finally:
            await container.close()
        records = TaskTestRecords(client, case.admin_headers)
        metadata = await client.get(
            "/api/metadata/objects/Task", headers=case.admin_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        fields = {field["key"]: field for field in metadata.json()["fields"]}
        assert fields["description"]["api"]["read"] is True
        assert fields["descriptionMarkdown"]["config"]["preserveEmpty"] is True
        before = cast("dict[str, object]", (await records.get("Task", task))["values"])
        assert before["description"] == old_value
        assert before["descriptionMarkdown"] is None
        markdown = "# Soundcheck\n\n- [ ] Check **monitor** levels"
        await records.patch("Task", task, descriptionMarkdown=markdown)
        saved = cast("dict[str, object]", (await records.get("Task", task))["values"])
        assert saved["descriptionMarkdown"] == markdown
        assert saved["description"] == old_value
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("Task", "read", "denied", "description"),
        )
        await assign_test_role(harness, case)
        member = await TaskTestRecords(client, case.member_headers).get("Task", task)
        values = cast("dict[str, object]", member["values"])
        assert "description" not in values
        assert "descriptionMarkdown" not in values
        await records.patch("Task", task, descriptionMarkdown="")
        cleared = cast("dict[str, object]", (await records.get("Task", task))["values"])
        assert cleared["descriptionMarkdown"] == ""
        assert cleared["description"] == old_value

    run_http_scenario(scenario, fresh_install=True)


def test_factory_task_schema_accepts_extensions_and_protects_required_roles() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        registry = await harness.container.get(Registry)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, "Task")
            assert definition.persistence == "physical"
            raw = cast("dict[str, object]", json.loads(definition.snapshot))
            fields = cast("dict[str, dict[str, object]]", raw["fields"])
            fields["note"] = {"type": "short_text"}
            await applier.apply_definitions(connection, [parse_definition(raw)])
            applied = await registry.get(connection, "Task")
            assert applied.id == definition.id
            assert applied.field("note").type == "short_text"
            assert applied.field("dueAt").id == definition.field("dueAt").id
        async with harness.database.engine.begin() as connection:
            del fields["dueAt"]
            with pytest.raises(
                DefinitionError,
                match=r"Field 'Task\.dueAt'.*managed by the application",
            ):
                await applier.apply_definitions(connection, [parse_definition(raw)])
        async with harness.database.engine.begin() as connection:
            user = await registry.get(connection, "User")
            with pytest.raises(
                DefinitionError, match="Factory entities cannot be deleted"
            ):
                await applier.preview_definitions(
                    connection,
                    [user],
                    removals=SchemaRemovals(objects=frozenset({definition.id})),
                )
        case = await setup_access_scenario(client, harness)
        metadata = await client.get(
            "/api/metadata/objects/Task", headers=case.admin_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        assert any(item["key"] == "note" for item in metadata.json()["fields"])

    run_http_scenario(scenario)


def test_completion_timestamp_follows_ordinary_task_updates() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        metadata = await client.get("/api/metadata/objects/Task", headers=headers)
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        model_revision = metadata.json()["modelRevision"]
        created = await client.post(
            "/api/records/Task",
            headers=headers,
            json={
                "modelRevision": model_revision,
                "values": {"name": "Plan rehearsal"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        record = created.json()
        assert record["values"]["completed"] is False
        assert record["values"]["completedAt"] is None
        assert record["values"]["rollUpDueDate"] is True
        url = f"/api/records/Task/{record['id']}"

        async def patch(values: dict[str, object]) -> httpx.Response:
            return await client.patch(
                url,
                headers=headers,
                json={
                    "expectedVersion": record["version"],
                    "modelRevision": model_revision,
                    "values": values,
                },
            )

        spoofed = await patch({"completedAt": "2026-01-01T00:00:00Z"})
        assert (
            HTTPStatus.BAD_REQUEST
            <= spoofed.status_code
            < HTTPStatus.INTERNAL_SERVER_ERROR
        )
        completed = await patch({"completed": True})
        assert completed.status_code == HTTPStatus.OK, completed.text
        record = completed.json()
        stamp = record["values"]["completedAt"]
        assert stamp
        assert record["values"]["completed"] is True
        repeat = await patch({"completed": True})
        assert repeat.status_code == HTTPStatus.OK, repeat.text
        assert repeat.json()["values"]["completedAt"] == stamp
        assert repeat.json()["version"] == record["version"]
        reopened = await patch({"completed": False})
        assert reopened.status_code == HTTPStatus.OK, reopened.text
        assert reopened.json()["values"]["completedAt"] is None

    run_http_scenario(scenario)


def test_subtasks_prevent_completion_and_cycles_in_ordinary_record_writes() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        metadata = await client.get("/api/metadata/objects/Task", headers=headers)
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        model_revision = metadata.json()["modelRevision"]

        async def create(values: dict[str, object]) -> str:
            response = await client.post(
                "/api/records/Task",
                headers=headers,
                json={"modelRevision": model_revision, "values": values},
            )
            assert response.status_code == HTTPStatus.CREATED, response.text
            return str(response.json()["id"])

        async def current(record_id: str) -> dict[str, object]:
            response = await client.get(
                f"/api/records/Task/{record_id}", headers=headers
            )
            assert response.status_code == HTTPStatus.OK, response.text
            return cast("dict[str, object]", response.json())

        async def patch(record_id: str, values: dict[str, object]) -> httpx.Response:
            return await client.patch(
                f"/api/records/Task/{record_id}",
                headers=headers,
                json={
                    "expectedVersion": (await current(record_id))["version"],
                    "modelRevision": model_revision,
                    "values": values,
                },
            )

        parent = await create({"name": "Rehearsal"})
        child = await create({"name": "Reserve a room", "parent": parent})
        before = await current(parent)
        invalid = await patch(parent, {"completed": True})
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, invalid.text
        assert invalid.json()["error"]["code"] == "TASK_SUBTASKS_INCOMPLETE"
        loop = await patch(parent, {"parent": child})
        assert loop.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, loop.text
        assert loop.json()["error"]["code"] == "TASK_HIERARCHY_CYCLE"
        assert await current(parent) == before
        finished = await patch(child, {"completed": True})
        assert finished.status_code == HTTPStatus.OK, finished.text
        after = cast("dict[str, object]", (await current(parent))["values"])
        assert after["completed"] is False
        result = await patch(parent, {"completed": True})
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json()["values"]["completed"] is True
        first = await create({"name": "First"})
        denied = await patch(first, {"parent": parent})
        assert denied.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert denied.json()["error"]["code"] == "TASK_PARENT_COMPLETED"
        second = await create({"name": "Second"})
        answers = await asyncio.gather(
            patch(first, {"parent": second}), patch(second, {"parent": first})
        )
        assert sum(answer.status_code == HTTPStatus.OK for answer in answers) == 1
        assert all(
            answer.status_code
            in {HTTPStatus.OK, HTTPStatus.CONFLICT, HTTPStatus.UNPROCESSABLE_ENTITY}
            for answer in answers
        )

    run_http_scenario(scenario)


def test_table_and_child_pages_count_only_readable_direct_subtasks() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        assigned = str(case.member_id)
        root = await records.create("Task", name="Root", assignee=assigned)
        child = await records.create(
            "Task", name="Child", assignee=assigned, parent=root
        )
        leaf = await records.create(
            "Task", name="Leaf", assignee=assigned, parent=child
        )
        await records.patch("Task", leaf, completed=True)
        await records.create("Task", name="Other owner's child", parent=child)

        async def rows(
            headers: dict[str, str], *, children: bool = False
        ) -> dict[str, dict[str, object]]:
            response = await client.post(
                "/api/relations/Task/parent/query"
                if children
                else "/api/views/Task/table/query",
                headers=headers,
                json={
                    "anchor": {"objectKey": "Task", "recordId": root},
                    "direction": "reverse",
                }
                if children
                else {},
            )
            assert response.status_code == HTTPStatus.OK, response.text
            return {row["id"]: row for row in response.json()["items"]}

        admin = await rows(case.admin_headers)
        assert admin[root]["subtaskCounts"] == {"total": 1, "completed": 0}
        assert admin[child]["subtaskCounts"] == {"total": 2, "completed": 1}
        assert admin[leaf]["subtaskCounts"] == {"total": 0, "completed": 0}
        assert (await rows(case.admin_headers, children=True))[child][
            "subtaskCounts"
        ] == admin[child]["subtaskCounts"]

        rules = (
            Permission("$admin.tasks", "read", "all"),
            Permission("Task", "read", "own"),
        )
        await permission_rules(harness, case, *rules)
        await assign_test_role(harness, case)
        member = await rows(case.member_headers)
        assert member[child]["subtaskCounts"] == {"total": 1, "completed": 1}
        assert (await rows(case.member_headers, children=True))[child][
            "subtaskCounts"
        ] == member[child]["subtaskCounts"]
        await permission_rules(
            harness, case, *rules, Permission("Task", "read", "denied", "completed")
        )
        assert "subtaskCounts" not in (await rows(case.member_headers))[child]
        await permission_rules(
            harness, case, *rules, Permission("Task", "read", "denied", "subtasks")
        )
        assert "subtaskCounts" not in (await rows(case.member_headers))[child]

    run_http_scenario(scenario)
