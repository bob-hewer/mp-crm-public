"""Factory Task contexts retain typed links and enforce access on inverse pages."""

from __future__ import annotations

import asyncio
import json
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.access.models import Permission
from mp_crm.options.sources import parse_catalogs
from mp_crm.orm.configuration.tables import resources
from mp_crm.records.definitions import parse_definition
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import crm_task_root_backfill, crm_task_roots
from mp_crm.workers.crm_task_root_backfill import CrmTaskRootBackfill
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_factory_upgrades_existing_combined_model_and_worker_resumes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        applier = await harness.container.get(SchemaApplier)
        entity = context_entity("RootUpgrade", enabled=False)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(entity)])
        existing = await TaskTestRecords(client, case.admin_headers).create(
            "RootUpgrade", name="Legacy"
        )
        enable = await client.post(
            "/api/pipelines/RootUpgrade/activate", json={}, headers=case.admin_headers
        )
        assert enable.is_success, enable.text
        async with harness.database.engine.begin() as connection:
            definition = await Registry().get(connection, "RootUpgrade")
            legacy = json.loads(definition.snapshot)
            legacy["ui"]["tasksEnabled"] = True
            catalogs = parse_catalogs(
                json.loads(
                    await connection.scalar(select(resources.c.catalogs_json)) or "[]"
                )
            )
            await applier.apply_definitions(
                connection, [parse_definition(legacy, option_catalogs=catalogs)]
            )
            await applier.reconcile_factory_schema(connection)
            assert (
                await connection.scalar(select(crm_task_root_backfill.c.object_key))
                == "RootUpgrade"
            )
        worker = await harness.container.get(CrmTaskRootBackfill)

        async def interrupt(*_args: object, **_kwargs: object) -> None:
            raise asyncio.CancelledError

        with monkeypatch.context() as patch:
            patch.setattr(worker.roots.store, "bind", interrupt)
            with pytest.raises(asyncio.CancelledError):
                await worker.once()
        async with harness.database.engine.begin() as connection:
            assert await connection.scalar(select(crm_task_roots.c.task_id)) is None
            assert (
                await connection.scalar(select(crm_task_root_backfill.c.object_key))
                == "RootUpgrade"
            )
        await worker.finish()
        state = await client.get(
            f"/api/task-planning/contexts/RootUpgrade/{existing}/root",
            headers=case.admin_headers,
        )
        assert state.is_success, state.text
        assert state.json()["active"]
        async with harness.database.engine.begin() as connection:
            current = await Registry().get(connection, "RootUpgrade")
            legacy = json.loads(current.snapshot)
            legacy["ui"]["recordViews"]["calendar"] = {"enabled": False}
            await applier.apply_definitions(
                connection, [parse_definition(legacy, option_catalogs=catalogs)]
            )
            await applier.reconcile_factory_schema(connection)
            upgraded = await Registry().get(connection, "RootUpgrade")
            assert (
                upgraded.field("scheduleStart").id == current.field("scheduleStart").id
            )
            assert (
                upgraded.field("scheduleDeadline").id
                == current.field("scheduleDeadline").id
            )
            assert (
                await connection.scalar(select(crm_task_root_backfill.c.object_key))
                is None
            )
            await applier.reconcile_factory_schema(connection)
            assert (
                await Registry().get(connection, "RootUpgrade")
            ).snapshot == upgraded.snapshot
        metadata = await client.get(
            "/api/metadata/objects/RootUpgrade", headers=case.admin_headers
        )
        assert metadata.is_success, metadata.text
        assert metadata.json()["ui"]["recordViews"]["calendar"]["enabled"] is True

    run_http_scenario(scenario, timeout=90)


def context_entity(key: str, *, enabled: bool) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": key,
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
        "ui": {"tasksEnabled": enabled},
    }


def test_task_inverse_is_not_exposed_in_crm_creation_and_root_survives() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [
                    parse_definition(context_entity("TestArtist", enabled=False)),
                    parse_definition(context_entity("TestProject", enabled=True)),
                    parse_definition(context_entity("TestOrder", enabled=True)),
                ],
            )
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        owner = TaskTestRecords(client, headers)
        for key in ("TestArtist", "TestProject", "TestOrder"):
            response = await client.get(f"/api/metadata/objects/{key}", headers=headers)
            assert response.is_success, response.text
            metadata = response.json()
            assert metadata["actions"]["create"]
            assert "tasks" not in metadata["valuesSchemas"]["create"]["properties"]
            assert "tasks" not in metadata["valuesSchemas"]["patch"]["properties"]
            assert all(item["field"] != "tasks" for item in metadata["relations"])
            assert "tasks" not in {item["key"] for item in metadata["fields"]}
            await owner.create(key, name=f"First {key}")

        activated = await client.post(
            "/api/pipelines/TestOrder/activate",
            headers=headers,
            json={},
        )
        assert activated.is_success, activated.text
        owner.revisions.clear()
        order = await owner.create("TestOrder", name="Second TestOrder")
        state = await client.get(
            f"/api/task-planning/contexts/TestOrder/{order}/root",
            headers=headers,
        )
        assert state.is_success, state.text
        assert state.json()["active"]
        assert state.json()["taskId"] is not None
        project = await owner.create("TestProject", name="With task")
        linked = await owner.create(
            "Task",
            name="Child task",
            contexts=[{"objectKey": "TestProject", "recordId": project}],
        )
        assert linked
        related = await client.post(
            "/api/relations/Task/contexts/query",
            headers=headers,
            json={
                "anchor": {"objectKey": "TestProject", "recordId": project},
                "direction": "reverse",
                "query": {},
            },
        )
        assert related.is_success, related.text
        assert linked in {item["id"] for item in related.json()["items"]}

    run_http_scenario(scenario, timeout=90)


def test_task_contexts_survive_opt_out_and_reverse_pages_respect_task_privacy() -> None:  # noqa: PLR0915
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:  # noqa: PLR0915
        applier = await harness.container.get(SchemaApplier)

        async def publish(*models: dict[str, object]) -> None:
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection, [parse_definition(item) for item in models]
                )

        await publish(
            context_entity("ProjectContext", enabled=True),
            context_entity("ArtistContext", enabled=True),
        )
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("ProjectContext", "read", "all"),
        )
        await assign_test_role(harness, case)
        owner = TaskTestRecords(client, case.admin_headers)

        project = {
            "objectKey": "ProjectContext",
            "recordId": await owner.create("ProjectContext", name="Record release"),
        }
        artist = {
            "objectKey": "ArtistContext",
            "recordId": await owner.create("ArtistContext", name="Performer"),
        }
        task = await owner.create("Task", name="Notify team", contexts=[project])
        private = await owner.create("TaskList", name="Personal", isPrivate=True)
        private_task = await owner.create(
            "Task", name="Personal notes", lists=[private]
        )

        async def workspace(**view: str) -> set[str]:
            response = await client.post(
                "/api/records/Task/query",
                headers=case.member_headers,
                json={"taskWorkspace": view},
            )
            assert response.is_success, response.text
            return {str(item["id"]) for item in response.json()["items"]}

        async def move(task_id: str, **destination: object) -> httpx.Response:
            row = await owner.get("Task", task_id)
            return await client.post(
                f"/api/records/Task/{task_id}/move-list",
                headers=case.admin_headers,
                json={
                    "expectedVersion": row["version"],
                    "modelRevision": row["modelRevision"],
                    **destination,
                },
            )

        async def project_tasks() -> httpx.Response:
            return await client.post(
                "/api/relations/Task/contexts/query",
                headers=case.member_headers,
                json={"anchor": project, "direction": "reverse", "query": {}},
            )

        row = await owner.get("Task", task)
        duplicate = await client.patch(
            f"/api/records/Task/{task}",
            headers=case.admin_headers,
            json={
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "values": {"contexts": [project, artist]},
            },
        )
        assert duplicate.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, duplicate.text
        response = await move(
            private_task,
            crmObject="ProjectContext",
            crmRecordId=project["recordId"],
            linkOnly=True,
        )
        assert response.is_success, response.text
        assert not response.json()["confirmationRequired"]
        private_location = await client.get(
            f"/api/records/Task/{private_task}/list-location",
            headers=case.admin_headers,
        )
        assert private_location.json()["listId"] == private
        assert {item["id"] for item in (await project_tasks()).json()["items"]} == {
            task
        }
        created = await client.post(
            "/api/records/Task",
            headers=case.admin_headers,
            json={
                "modelRevision": row["modelRevision"],
                "crmObject": "ProjectContext",
                "values": {"name": "Independent in CRM"},
            },
        )
        assert created.is_success, created.text
        standalone = str(created.json()["id"])
        hidden = await client.post(
            "/api/records/Task",
            headers=case.admin_headers,
            json={
                "modelRevision": row["modelRevision"],
                "crmObject": "ArtistContext",
                "values": {"name": "Restricted CRM workspace"},
            },
        )
        assert hidden.status_code == HTTPStatus.CREATED, hidden.text
        denied = await client.get(
            f"/api/records/Task/{hidden.json()['id']}",
            headers=case.member_headers,
        )
        assert denied.status_code in {HTTPStatus.FORBIDDEN, HTTPStatus.NOT_FOUND}
        other = await owner.create("Task", name="Another independent task")
        moved = await move(other, crmObject="ProjectContext")
        assert moved.is_success, moved.text
        assert moved.json()["contextRequired"] is False
        assert await workspace(kind="crm", objectKey="ProjectContext") == {
            task,
            standalone,
            other,
        }
        child = await owner.create("Task", name="Child", parent=other)
        nested = await move(other, crmObject="ProjectContext", parentId=task)
        assert nested.is_success, nested.text
        assert {item["id"] for item in (await project_tasks()).json()["items"]} == {
            task,
            other,
            child,
        }

        async def reject_cross_parent_reorder() -> None:
            row = await owner.get("Task", other)
            bypass = await client.post(
                f"/api/records/Task/{other}/reorder-list",
                headers=case.admin_headers,
                json={
                    "expectedVersion": row["version"],
                    "modelRevision": row["modelRevision"],
                    "anchor": standalone,
                    "asSibling": True,
                    "placement": "after",
                },
            )
            assert bypass.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, bypass.text
            assert (await owner.get("Task", other))["version"] == row["version"]
            assert {item["id"] for item in (await project_tasks()).json()["items"]} == {
                task,
                other,
                child,
            }

        async def reject_partial_owner_edit(task_id: str) -> None:
            record = await owner.get("Task", task_id)
            result = await client.patch(
                f"/api/records/Task/{task_id}",
                headers=case.admin_headers,
                json={
                    "expectedVersion": record["version"],
                    "modelRevision": record["modelRevision"],
                    "values": {"contexts": []},
                },
            )
            assert result.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, result.text
            assert (await owner.get("Task", task_id))["version"] == record["version"]

        await reject_partial_owner_edit(other)
        await reject_partial_owner_edit(child)
        await reject_cross_parent_reorder()
        detached = await move(other, crmObject="ProjectContext", detachRecord=True)
        assert detached.is_success, detached.text
        assert {item["id"] for item in (await project_tasks()).json()["items"]} == {
            task
        }
        assert await workspace(kind="crm", objectKey="ProjectContext") == {
            task,
            standalone,
            other,
            child,
        }
        await publish(context_entity("ProjectContext", enabled=False))
        assert (await project_tasks()).status_code == HTTPStatus.FORBIDDEN
        assert {task, standalone, other, child} <= await workspace(kind="inbox")
        await publish(context_entity("ProjectContext", enabled=True))
        assert await workspace(kind="crm", objectKey="ProjectContext") == {
            task,
            standalone,
            other,
            child,
        }

    run_http_scenario(scenario)


def test_root_activation_outcome_and_schedule_mirror() -> None:  # noqa: PLR0915
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:  # noqa: PLR0915
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        owner = TaskTestRecords(client, headers)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [parse_definition(context_entity("RootProject", enabled=True))],
            )
        record_id = await owner.create("RootProject", name="Album")
        child = await owner.create(
            "Task",
            name="Track",
            contexts=[{"objectKey": "RootProject", "recordId": record_id}],
        )
        endpoint = f"/api/task-planning/contexts/RootProject/{record_id}"
        prior = await client.get(endpoint + "/root", headers=headers)
        assert prior.is_success, prior.text
        assert prior.json()["active"] is False
        activated = await client.post(
            "/api/pipelines/RootProject/activate", headers=headers, json={}
        )
        assert activated.is_success, activated.text
        state = await client.get(endpoint + "/root", headers=headers)
        assert state.is_success, state.text
        root = state.json()["taskId"]
        assert state.json()["outcome"] == "open"
        root_row = (
            await client.get(f"/api/records/Task/{root}", headers=headers)
        ).json()
        assert root_row["values"]["isCrmRoot"] is True
        children = await client.post(
            "/api/records/Task/query",
            headers=headers,
            json={
                "filters": [
                    {
                        "field": "parent",
                        "op": "eq",
                        "value": {"objectKey": "Task", "recordId": root},
                    }
                ]
            },
        )
        assert children.is_success, children.text
        assert [row["id"] for row in children.json()["items"]] == [child]
        owner.revisions.pop("Task", None)
        private = await owner.create(
            "TaskList", name="Personal production", isPrivate=True
        )
        draft = await owner.create("Task", name="Draft track", lists=[private])
        desc = await owner.create("Task", name="Draft stems", parent=draft)
        row = await owner.get("Task", draft)
        edit = {
            "modelRevision": row["modelRevision"],
            "expectedVersion": row["version"],
        }
        crm_ref = {"objectKey": "RootProject", "recordId": record_id}
        for values in (
            {"contexts": [crm_ref]},
            {"contexts": [crm_ref], "lists": [], "parent": root},
        ):
            rejected = await client.patch(
                f"/api/records/Task/{draft}",
                headers=headers,
                json={**edit, "values": values},
            )
            assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, (
                rejected.text
            )
        command = {
            **edit,
            "linkOnly": True,
            "crmObject": "RootProject",
            "crmRecordId": record_id,
        }
        move_url = f"/api/records/Task/{draft}/move-list"
        prompt = await client.post(move_url, headers=headers, json=command)
        assert prompt.is_success, prompt.text
        assert prompt.json()["confirmationRequired"]
        assert (await owner.get("Task", draft))["version"] == row["version"]
        applied = await client.post(
            move_url, headers=headers, json={**command, "confirmed": True}
        )
        assert applied.is_success, applied.text
        assert not applied.json()["confirmationRequired"]
        for member in (draft, desc):
            location = await client.get(
                f"/api/records/Task/{member}/list-location", headers=headers
            )
            assert location.json().get("crmObject") == "RootProject", location.text
        extracted = await client.post(
            move_url,
            headers=headers,
            json={
                **edit,
                "expectedVersion": (await owner.get("Task", draft))["version"],
                "crmObject": "RootProject",
                "detachRecord": True,
            },
        )
        assert extracted.is_success, extracted.text
        await owner.patch("Task", child, completed=True)
        metadata = await client.get(
            "/api/metadata/objects/RootProject", headers=headers
        )
        assert metadata.is_success
        ui = metadata.json()["ui"]
        calendar = ui["recordViews"]["calendar"]
        assert calendar["enabled"] is True
        assert calendar["startField"] == ui["schedule"]["startField"] == "scheduleStart"
        assert calendar["endField"] == ui["schedule"]["endField"] == "scheduleEnd"
        assert ui["taskDeadlineField"] == "scheduleDeadline"
        model = metadata.json()["modelRevision"]
        owner.revisions.update(RootProject=model, Task=model)
        await owner.patch(
            "RootProject",
            record_id,
            scheduleStart="2027-01-02T10:00:00Z",
            scheduleEnd="2027-01-02T12:00:00Z",
        )
        mirrored = (
            await client.get(f"/api/records/Task/{root}", headers=headers)
        ).json()
        assert mirrored["values"]["startAt"] == "2027-01-02T10:00:00Z"
        await owner.patch("Task", root, dueAt="2027-01-05T12:00:00Z")
        source = (
            await client.get(f"/api/records/RootProject/{record_id}", headers=headers)
        ).json()
        assert source["values"]["scheduleDeadline"] == "2027-01-05T12:00:00Z"
        cancel = await client.post(
            endpoint + "/outcome",
            headers=headers,
            json={
                "modelRevision": model,
                "expectedVersion": source["version"],
                "outcome": "failure",
            },
        )
        assert cancel.is_success, cancel.text
        assert cancel.json()["outcome"] == "failure"
        assert (await client.get(f"/api/records/Task/{root}", headers=headers)).json()[
            "values"
        ]["taskOutcome"] == "failure"
        await owner.patch("Task", root, completed=False)
        assert (await client.get(endpoint + "/root", headers=headers)).json()[
            "outcome"
        ] == "open"

        second = await owner.create("RootProject", name="Follow-up")
        next_url = f"/api/task-planning/contexts/RootProject/{second}/root"
        second_state = (await client.get(next_url, headers=headers)).json()
        assert second_state["taskId"] != root
        async with harness.database.engine.connect() as connection:
            project = await Registry().get(connection, "RootProject")
        configured = await client.put(
            f"/api/task-planning/lists/{project.id}/boards",
            headers=headers,
            json={"expectedRevision": 0, "autoScheduleParents": True, "boards": []},
        )
        assert configured.is_success, configured.text
        attached = await owner.create(
            "Task",
            name="New session",
            contexts=[{"objectKey": "RootProject", "recordId": second}],
        )
        await owner.patch(
            "Task",
            attached,
            startAt="2027-01-10T11:00:00Z",
            scheduledEndAt="2027-01-10T13:00:00Z",
        )
        next_record = (
            await client.get(f"/api/records/RootProject/{second}", headers=headers)
        ).json()
        assert next_record["values"]["scheduleStart"] == "2027-01-10T11:00:00Z"
        assert next_record["values"]["scheduleEnd"] == "2027-01-10T13:00:00Z"
        impact = await client.get(
            "/api/task-planning/contexts/RootProject/impact", headers=headers
        )
        assert impact.json() == {"count": 2}
        current_rule = (
            await client.get("/api/pipelines/RootProject/settings", headers=headers)
        ).json()
        revision = current_rule.pop("revision")
        current_rule["pipelines"][0]["active"] = False
        disabled = await client.put(
            "/api/pipelines/RootProject",
            headers=headers,
            json={**current_rule, "expectedRevision": revision},
        )
        assert disabled.is_success, disabled.text
        assert (await client.get(next_url, headers=headers)).json()["active"] is False
        owner.revisions.pop("RootProject", None)
        paused = await owner.create("RootProject", name="While paused")
        current_rule["pipelines"][0]["active"] = True
        reactivated = await client.put(
            "/api/pipelines/RootProject",
            headers=headers,
            json={**current_rule, "expectedRevision": disabled.json()["revision"]},
        )
        assert reactivated.is_success, reactivated.text
        assert (await client.get(next_url, headers=headers)).json()[
            "taskId"
        ] == second_state["taskId"]
        assert (
            await client.get(
                f"/api/task-planning/contexts/RootProject/{paused}/root",
                headers=headers,
            )
        ).json()["active"] is True

    run_http_scenario(scenario, timeout=90)


def test_root_backfill_distinguishes_real_closure_from_activation_seed() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        owner = TaskTestRecords(client, headers)
        entity = context_entity("RootHistory", enabled=False)
        fields = cast("dict[str,object]", entity["fields"])
        fields["reason"] = {"type": "short_text"}
        fields["status"] = {
            "type": "enum",
            "config": {
                "options": [
                    {"key": "new", "label": "New", "color": "#4477cc"},
                    {"key": "completed", "label": "Done", "color": "#448844"},
                    {"key": "cancelled", "label": "Cancelled", "color": "#bb4444"},
                ]
            },
        }
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(entity)])
        legacy = await owner.create(
            "RootHistory", name="Legacy closed", status="completed"
        )
        activated = await client.post(
            "/api/pipelines/RootHistory/activate",
            headers=headers,
            json={"statusField": "status"},
        )
        assert activated.is_success, activated.text
        owner.revisions.clear()
        recent = await owner.create("RootHistory", name="Recent closed")
        await owner.patch("RootHistory", recent, status="completed")
        cancelled = await owner.create("RootHistory", name="Cancelled")
        await owner.patch("RootHistory", cancelled, status="cancelled")
        export = (
            await client.get("/api/admin/configuration/export", headers=headers)
        ).json()
        bundle = export["bundle"]
        next(item for item in bundle["entities"] if item["key"] == "RootHistory")["ui"][
            "tasksEnabled"
        ] = True
        plan = await client.post(
            "/api/admin/configuration/plan", headers=headers, json={"bundle": bundle}
        )
        assert plan.is_success, plan.text
        save = await client.post(
            "/api/admin/configuration/publish",
            headers=headers,
            json={
                "bundle": bundle,
                "expectedRevision": export["revision"],
                "expectedSourceDigest": plan.json()["sourceDigest"],
            },
        )
        assert save.is_success, save.text

        async def root_row(source_id: str) -> dict[str, object]:
            state = await client.get(
                f"/api/task-planning/contexts/RootHistory/{source_id}/root",
                headers=headers,
            )
            assert state.is_success, state.text
            task = (
                await client.get(
                    "/api/records/Task/" + state.json()["taskId"], headers=headers
                )
            ).json()
            return cast("dict[str, object]", task["values"])

        old = await root_row(legacy)
        assert old["taskOutcome"] == "success"
        assert old["startAt"] is None
        assert old["scheduledEndAt"] is None
        assert old["completedAt"] is None
        completed = await root_row(recent)
        assert completed["startAt"] is not None
        assert completed["scheduledEndAt"] == completed["completedAt"]
        rejected = await root_row(cancelled)
        assert rejected["taskOutcome"] == "failure"
        assert rejected["scheduledEndAt"] is None

    run_http_scenario(scenario, timeout=60)


def test_concurrent_root_activation_and_required_outcome_fields_rollback() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        owner = TaskTestRecords(client, headers)
        entity = context_entity("RootReview", enabled=True)
        cast("dict[str,object]", entity["fields"])["reason"] = {"type": "short_text"}
        async with harness.database.engine.begin() as connection:
            await (await harness.container.get(SchemaApplier)).apply_definitions(
                connection, [parse_definition(entity)]
            )
        source = await owner.create("RootReview", name="Review")
        activations = await asyncio.gather(
            *(
                client.post(
                    "/api/pipelines/RootReview/activate", json={}, headers=headers
                )
                for _ in range(2)
            )
        )
        for response in activations:
            assert response.is_success, response.text
        impact = await client.get(
            "/api/task-planning/contexts/RootReview/impact", headers=headers
        )
        assert impact.json() == {"count": 1}
        conf = (
            await client.get("/api/pipelines/RootReview/settings", headers=headers)
        ).json()
        revision = conf.pop("revision")
        next(s for s in conf["pipelines"][0]["stages"] if s["role"] == "success")[
            "requiredFields"
        ] = ["reason"]
        changed = await client.put(
            "/api/pipelines/RootReview",
            headers=headers,
            json={**conf, "expectedRevision": revision},
        )
        assert changed.is_success, changed.text
        url = f"/api/task-planning/contexts/RootReview/{source}"
        state = (await client.get(url + "/root", headers=headers)).json()
        meta = (await client.get("/api/metadata/objects/Task", headers=headers)).json()
        failed = await client.patch(
            f"/api/records/Task/{state['taskId']}",
            headers=headers,
            json={
                "expectedVersion": state["taskVersion"],
                "modelRevision": meta["modelRevision"],
                "values": {"completed": True},
            },
        )
        assert failed.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, failed.text
        assert (await client.get(url + "/root", headers=headers)).json() == state
        from_task = await client.post(
            f"/api/task-planning/tasks/{state['taskId']}/outcome",
            headers=headers,
            json={
                "expectedVersion": state["taskVersion"],
                "modelRevision": meta["modelRevision"],
                "outcome": "success",
            },
        )
        assert from_task.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, from_task.text
        details = from_task.json()["error"]["details"]
        assert (details["objectKey"], details["recordId"]) == ("RootReview", source)
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("Task", "update", "all"),
        )
        await assign_test_role(harness, case)
        member_model = (
            await client.get("/api/metadata/objects/Task", headers=case.member_headers)
        ).json()
        denied = await client.post(
            f"/api/task-planning/tasks/{state['taskId']}/outcome",
            headers=case.member_headers,
            json={
                "expectedVersion": state["taskVersion"],
                "modelRevision": member_model["modelRevision"],
                "outcome": "success",
            },
        )
        assert denied.status_code in {HTTPStatus.FORBIDDEN, HTTPStatus.NOT_FOUND}, (
            denied.text
        )
        assert source not in denied.text
        assert (await client.get(url + "/root", headers=headers)).json() == state
        done = await client.post(
            url + "/outcome",
            headers=headers,
            json={
                "expectedVersion": state["recordVersion"],
                "modelRevision": meta["modelRevision"],
                "outcome": "success",
                "inputs": {"reason": "Accepted"},
            },
        )
        assert done.is_success, done.text
        assert done.json()["outcome"] == "success"

    run_http_scenario(scenario, timeout=60)


def test_crm_subtask_creation_inherits_one_compatible_record() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        async with harness.database.engine.begin() as connection:
            await (await harness.container.get(SchemaApplier)).apply_definitions(
                connection, [parse_definition(context_entity("Album", enabled=True))]
            )
            album = await Registry().get(connection, "Album")
        board_id = str(uuid4())
        routed = await client.put(
            f"/api/task-planning/lists/{album.id}/boards",
            headers=case.admin_headers,
            json={
                "expectedRevision": 0,
                "listDefaultChildTypeId": "event",
                "autoScheduleParents": True,
                "crmOptions": {"subtaskDepth": 7, "manualBooking": True},
                "boards": [
                    {
                        "id": board_id,
                        "key": "recording",
                        "name": "Recording",
                        "allowedTypeIds": ["event"],
                        "autoTypeIds": ["event"],
                    }
                ],
            },
        )
        assert routed.is_success, routed.text
        url = f"/api/task-planning/lists/{album.id}/boards"
        reread = await client.get(url, headers=case.admin_headers)
        assert reread.json()["crmOptions"] == {"subtaskDepth": 7, "manualBooking": True}
        sources = "/api/task-planning/booking-sources"
        enabled = await client.get(sources, headers=case.admin_headers)
        assert "Album" in {o["objectKey"] for o in enabled.json()["objects"]}
        revision = await client.put(
            url,
            headers=case.admin_headers,
            json={"expectedRevision": 1, "boards": routed.json()["boards"]},
        )
        assert revision.json()["autoScheduleParents"] is True
        assert revision.json()["crmOptions"] == reread.json()["crmOptions"]
        changed = await client.put(
            url,
            headers=case.admin_headers,
            json={
                "expectedRevision": 2,
                "boards": routed.json()["boards"],
                "autoScheduleParents": False,
                "crmOptions": {"subtaskDepth": 1, "manualBooking": False},
            },
        )
        assert changed.is_success, changed.text
        assert (await client.get(url, headers=case.admin_headers)).json()[
            "autoScheduleParents"
        ] is False
        disabled = await client.get(sources, headers=case.admin_headers)
        assert "Album" not in {o["objectKey"] for o in disabled.json()["objects"]}
        tasks = TaskTestRecords(client, case.admin_headers)
        one = {
            "objectKey": "Album",
            "recordId": await tasks.create("Album", name="One"),
        }
        two = {
            "objectKey": "Album",
            "recordId": await tasks.create("Album", name="Two"),
        }
        parent = await tasks.create("Task", name="Record session", contexts=[one])
        private = await tasks.create("TaskList", name="Private", isPrivate=True)
        personal = await tasks.create("Task", name="Personal", lists=[private])
        revision = (await tasks.get("Task", parent))["modelRevision"]

        async def create(parent_id: str, **values: object) -> httpx.Response:
            return await client.post(
                "/api/records/Task",
                headers=case.admin_headers,
                json={
                    "modelRevision": revision,
                    "crmObject": "Album",
                    "values": {"parent": parent_id, "name": "Mic setup", **values},
                },
            )

        assert (await create(personal)).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert (
            await create(parent, contexts=[two])
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        saved = await create(parent)
        assert saved.status_code == HTTPStatus.CREATED, saved.text
        assert saved.json()["values"]["typeId"] == "event"
        assert saved.json()["values"]["boardId"] == board_id
        assert (
            saved.json()["values"]["stageId"]
            == routed.json()["boards"][0]["defaultStageId"]
        )
        related = await client.post(
            "/api/relations/Task/contexts/query",
            headers=case.admin_headers,
            json={"anchor": one, "direction": "reverse", "query": {}},
        )
        assert {item["id"] for item in related.json()["items"]} == {
            parent,
            saved.json()["id"],
        }

    run_http_scenario(scenario)
