"Deferred live metadata, resource redaction and configuration HTTP scenarios."

from __future__ import annotations

import asyncio
import json
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import select, update

from mp_crm.core.access.models import Permission
from mp_crm.orm.configuration.tables import resources
from mp_crm.records.definitions import parse_definition
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import crm_task_root_backfill, record_table
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    from pathlib import Path


if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ROOT = "/api/admin/configuration"


async def _publication(
    client: httpx.AsyncClient, bundle: dict[str, object], headers: dict[str, str]
) -> httpx.Response:
    response = await client.post(
        ROOT + "/plan", json={"bundle": bundle}, headers=headers
    )
    assert response.status_code == HTTPStatus.OK, response.text
    plan = response.json()
    return await client.post(
        ROOT + "/publish",
        headers=headers,
        json={
            "bundle": bundle,
            "expectedRevision": plan["baseRevision"],
            "expectedSourceDigest": plan["sourceDigest"],
        },
    )


def test_configuration_http_is_admin_only_csrf_protected_and_path_free(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        assert (
            await client.get(ROOT + "/export", headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        exported = await client.get(ROOT + "/export")
        assert exported.status_code == HTTPStatus.OK
        pending = await client.get(ROOT + "/retirements")
        assert pending.status_code == HTTPStatus.OK
        assert pending.json() == {"fields": []}
        stale = await client.post(
            ROOT + "/retirements/resolve",
            headers=case.admin_headers,
            json={
                "decisionId": str(uuid4()),
                "objectKey": "Example",
                "fieldKey": "expired",
                "action": "keep",
            },
        )
        assert stale.status_code == HTTPStatus.CONFLICT
        bundle = exported.json()["bundle"]
        response = await client.post(
            ROOT + "/publish",
            json={
                "bundle": bundle,
                "expectedRevision": exported.json()["revision"],
                "expectedSourceDigest": exported.json()["revision"],
            },
        )
        assert response.status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(
                ROOT + "/plan",
                headers=case.admin_headers,
                json={"bundle": bundle, "path": "../../secret"},
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        assert (
            await client.get(ROOT + "/editor", headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        descriptor = await client.get(ROOT + "/editor")
        assert descriptor.status_code == HTTPStatus.OK
        assert "currency" in {item["key"] for item in descriptor.json()["types"]}
        entity = next(item for item in bundle["entities"] if item["key"] == BUSINESS)
        field_options = await client.post(
            ROOT + "/editor/view-fields",
            headers=case.admin_headers,
            json={"entity": entity},
        )
        assert field_options.status_code == HTTPStatus.OK, field_options.text
        assert isinstance(field_options.json()["kanban"]["statusField"], list)
        assert (
            await client.post(
                ROOT + "/editor/view-fields",
                headers=case.member_headers,
                json={"entity": entity},
            )
        ).status_code == HTTPStatus.FORBIDDEN
        assert not await asyncio.to_thread(lambda: list(tmp_path.iterdir()))

    run_http_scenario(scenario)


def test_calendar_toggle_drops_empty_fields_and_restores_saved_deadline(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        entity = next(item for item in bundle["entities"] if item["key"] == BUSINESS)
        mapping = {
            "enabled": True,
            "startField": "scheduleStart",
            "endField": "scheduleEnd",
            "durationField": "scheduleDuration",
            "allDayField": "scheduleAllDay",
        }
        drivers = {
            "scheduleStart": {"type": "datetime"},
            "scheduleEnd": {"type": "datetime"},
            "scheduleDuration": {"type": "duration"},
            "scheduleAllDay": {"type": "boolean", "defaultValue": False},
        }

        async def toggle(*, enabled: bool) -> None:
            nonlocal bundle, entity
            entity["fields"].update(
                {
                    key: field | {"archived": not enabled}
                    for key, field in drivers.items()
                }
            )
            ui = entity.setdefault("ui", {})
            ui.update(
                recordViews={"calendar": mapping if enabled else {"enabled": False}},
                schedule={
                    **ui.get("schedule", {}),
                    "mapping": mapping,
                    "managed": True,
                    "standalone": False,
                    "archived": not enabled,
                },
            )
            response = await _publication(client, bundle, case.admin_headers)
            assert response.status_code == HTTPStatus.OK, response.text
            bundle = response.json()["bundle"]
            entity = next(
                item for item in bundle["entities"] if item["key"] == BUSINESS
            )

        async def create(values: dict[str, object]) -> dict[str, object]:
            descriptor = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
            response = await client.post(
                f"/api/records/{BUSINESS}",
                headers=case.admin_headers,
                json={"modelRevision": descriptor["modelRevision"], "values": values},
            )
            assert response.status_code == HTTPStatus.CREATED, response.text
            return response.json()

        await toggle(enabled=True)
        deadline = entity["ui"]["taskDeadlineField"]
        await create({"name": "No schedule"})
        await toggle(enabled=False)
        assert not (drivers.keys() & entity["fields"].keys())
        assert "schedule" not in entity["ui"]
        assert deadline not in entity["fields"]
        assert "taskDeadlineField" not in entity["ui"]

        await toggle(enabled=True)
        timestamp = "2026-11-15T10:00:00Z"
        created = await create({"name": "Scheduled", deadline: timestamp})
        await toggle(enabled=False)
        descriptor = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        assert "schedule" not in descriptor["ui"]
        assert "taskDeadlineField" not in descriptor["ui"]
        assert not (drivers.keys() & {field["key"] for field in descriptor["fields"]})

        await toggle(enabled=True)
        descriptor = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        assert descriptor["ui"]["schedule"]["startField"] == "scheduleStart"
        assert descriptor["ui"]["taskDeadlineField"] == deadline
        assert "tasksEnabled" not in descriptor["ui"]
        assert {
            field["key"] for field in descriptor["fields"] if field.get("schedulePart")
        } == {*drivers, deadline}
        table = await client.post(
            f"/api/views/{BUSINESS}/table/query", headers=case.admin_headers, json={}
        )
        assert table.status_code == HTTPStatus.OK, table.text
        row = next(
            item for item in table.json()["items"] if item["id"] == created["id"]
        )
        created_values = cast("dict[str, object]", created["values"])
        assert row["values"][deadline] == created_values[deadline]

    run_http_scenario(scenario)


def test_factory_upgrades_an_existing_calendar_without_scheduling_root_tasks() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        await setup_access_scenario(client, harness)
        applier = await harness.container.get(SchemaApplier)
        ui: dict[str, object] = {
            "recordViews": {
                "calendar": {"enabled": True, "startField": "starts", "point": True}
            }
        }
        source = {
            "formatVersion": 2,
            "key": "LegacyCalendar",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "starts": {"type": "datetime"},
                "scheduleDeadline": {"type": "short_text"},
            },
            "ui": ui,
        }
        async with harness.database.engine.begin() as connection:
            with_deadline = source | {
                "key": "LegacyCalendarWithDeadline",
                "ui": ui | {"taskDeadlineField": "starts"},
            }
            inactive_group = source | {
                "key": "LegacyCalendarWithInactiveGroup",
                "ui": ui
                | {
                    "schedule": {
                        "managed": False,
                        "standalone": False,
                        "archived": False,
                        "mapping": {"enabled": False},
                    }
                },
            }
            legacy = [
                parse_definition(item)
                for item in (source, with_deadline, inactive_group)
            ]
            await applier.apply_definitions(connection, legacy)
            before = await Registry().get(connection, "LegacyCalendar")
            result = await applier.reconcile_factory_schema(connection)
            assert {item.key for item in legacy} <= set(result.changed_objects)
            upgraded = await Registry().get(connection, "LegacyCalendar")
            assert upgraded.field("starts").id == before.field("starts").id
            assert upgraded.field("scheduleDeadline").type == "short_text"
            assert upgraded.field("scheduleDeadline2").type == "datetime"
            assert (
                await connection.scalar(select(crm_task_root_backfill.c.object_key))
                is None
            )
            result = await applier.reconcile_factory_schema(connection)
            assert "LegacyCalendar" not in result.changed_objects
        response = await client.get("/api/metadata/objects/LegacyCalendar")
        assert response.is_success, response.text
        assert response.json()["ui"]["taskDeadlineField"] == "scheduleDeadline2"
        assert response.json()["ui"]["schedule"]["startField"] == "starts"
        assert "tasksEnabled" not in response.json()["ui"]
        existing = (
            await client.get("/api/metadata/objects/LegacyCalendarWithDeadline")
        ).json()
        assert existing["ui"]["taskDeadlineField"] == "starts"
        assert existing["ui"]["schedule"]["startField"] == "starts"
        repaired = await client.get(
            "/api/metadata/objects/LegacyCalendarWithInactiveGroup"
        )
        assert repaired.is_success, repaired.text
        assert repaired.json()["ui"]["schedule"]["startField"] == "starts"

    run_http_scenario(scenario)


def test_factory_retires_legacy_schedules_when_calendar_is_off() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        applier = await harness.container.get(SchemaApplier)
        drivers = {
            "scheduleStart": {"type": "datetime"},
            "scheduleEnd": {"type": "datetime"},
            "scheduleAllDay": {"type": "boolean", "defaultValue": False},
            "scheduleDuration": {"type": "duration"},
            "scheduleDeadline": {"type": "datetime"},
        }
        source = {
            "formatVersion": 2,
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}, **drivers},
            "ui": {
                "recordViews": {"calendar": {"enabled": False}},
                "schedule": {
                    "managed": True,
                    "deadlineManaged": True,
                    "standalone": True,
                    "archived": False,
                    "mapping": {
                        "enabled": True,
                        "startField": "scheduleStart",
                        "endField": "scheduleEnd",
                        "allDayField": "scheduleAllDay",
                        "durationField": "scheduleDuration",
                    },
                },
                "taskDeadlineField": "scheduleDeadline",
            },
        }
        empty, used = "LegacyEmptySchedule", "LegacyUsedSchedule"
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [parse_definition(source | {"key": key}) for key in (empty, used)],
                publication=PublicationOptions(
                    layout_sources=[
                        {
                            "formatVersion": 3,
                            "entity": empty,
                            "kind": "kanban",
                            "fields": ["name", "scheduleStart"],
                        }
                    ]
                ),
            )
            await connection.execute(
                update(resources).values(
                    translations_json=json.dumps(
                        {
                            "en": {
                                "common": {},
                                "entities": {
                                    empty: {
                                        "fields": {
                                            "scheduleStart": "Start",
                                            "name": "Name",
                                        },
                                    },
                                },
                            }
                        }
                    )
                )
            )
        for key, extra in (
            (empty, {}),
            (used, {"scheduleDeadline": "2026-11-21T10:00:00Z"}),
        ):
            descriptor = (await client.get(f"/api/metadata/objects/{key}")).json()
            response = await client.post(
                f"/api/records/{key}",
                headers=case.admin_headers,
                json={
                    "modelRevision": descriptor["modelRevision"],
                    "values": {"name": key, **extra},
                },
            )
            assert response.status_code == HTTPStatus.CREATED, response.text
            if key == used:
                record = response.json()
                deleted = await client.post(
                    f"/api/records/{key}/{record['id']}/delete",
                    headers=case.admin_headers,
                    json={
                        "modelRevision": record["modelRevision"],
                        "expectedVersion": record["version"],
                    },
                )
                assert deleted.is_success, deleted.text

        async with harness.database.engine.begin() as connection:
            before = await Registry().get(connection, used)
            result = await applier.reconcile_factory_schema(connection)
            assert {empty, used} <= set(result.changed_objects)
            emptied = await Registry().get(connection, empty)
            assert not drivers.keys() & {field.key for field in emptied.fields}
            retained = await Registry().get(connection, used)
            for key in drivers:
                assert retained.field(key).id == before.field(key).id
                assert retained.field(key).archived
            stored = await connection.scalar(
                select(record_table(retained).c.scheduleDeadline)
            )
            assert stored is not None
            assert stored.isoformat() == "2026-11-21T10:00:00+00:00"
            result = await applier.reconcile_factory_schema(connection)
            assert not ({empty, used} & set(result.changed_objects))
        descriptor = (await client.get(f"/api/metadata/objects/{used}")).json()
        assert "schedule" not in descriptor["ui"]
        assert not drivers.keys() & {field["key"] for field in descriptor["fields"]}
        exported = await client.get(ROOT + "/export")
        assert exported.is_success, exported.text
        bundle = exported.json()["bundle"]
        layout = next(item for item in bundle["layouts"] if item["entity"] == empty)
        assert layout["fields"] == ["name"]
        assert bundle["translations"]["en"]["entities"][empty]["fields"] == {
            "name": "Name"
        }

    run_http_scenario(scenario)


def test_layout_publication_adds_only_declared_task_fields(tmp_path: Path) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        task = next(entity for entity in bundle["entities"] if entity["key"] == "Task")
        additions = ["customTaskText", "customTaskAmount"]
        task["fields"][additions[0]] = {"type": "short_text"}
        task["fields"][additions[1]] = {
            "type": "currency",
            "config": {"currency": "RUB"},
        }
        placements = [
            {
                "id": key,
                "kind": "field",
                "field": key,
                "x": 0,
                "y": i,
                "width": 12,
                "height": 1,
            }
            for i, key in enumerate(additions)
        ]
        layout: dict[str, object] = {
            "formatVersion": 4,
            "entity": "Task",
            "kind": "detail",
            "main": {
                "id": "main",
                "kind": "group",
                "x": 0,
                "y": 0,
                "width": 12,
                "height": 1,
                "children": [],
            },
            "tabs": [{"id": "first", "widgets": []}],
            "startTab": "first",
            "taskListTemplates": {"inbox": placements},
        }
        bundle["layouts"] = [
            entry
            for entry in bundle["layouts"]
            if (entry["entity"], entry["kind"]) != ("Task", "detail")
        ] + [layout]
        for fields in ([], [{"objectKey": "Task", "fieldKey": additions[0]}]):
            denied = await client.post(
                ROOT + "/plan",
                headers=case.admin_headers,
                json={"bundle": bundle, "layoutFields": fields},
            )
            assert denied.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, denied.text
        envelope = {
            "bundle": bundle,
            "layoutFields": [
                {"objectKey": "Task", "fieldKey": key} for key in additions
            ],
        }
        plan = await client.post(
            ROOT + "/plan", headers=case.admin_headers, json=envelope
        )
        assert plan.status_code == HTTPStatus.OK, plan.text
        prepared = plan.json()
        response = await client.post(
            ROOT + "/publish",
            headers=case.admin_headers,
            json={
                **envelope,
                "expectedRevision": prepared["baseRevision"],
                "expectedSourceDigest": prepared["sourceDigest"],
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        saved = (await client.get(ROOT + "/export")).json()["bundle"]
        saved_task = next(
            entity for entity in saved["entities"] if entity["key"] == "Task"
        )
        assert all(key in saved_task["fields"] for key in additions)
        catalogue = (await client.get(ROOT + "/editor")).json()["managedFactoryFields"]
        protected_key = next(
            key for key in catalogue["Task"] if key in saved_task["fields"]
        )
        assert all(key not in catalogue["Task"] for key in additions)
        saved_task["fields"][additions[0]]["hidden"] = True
        edit = {
            "bundle": saved,
            "layoutFields": [{"objectKey": "Task", "fieldKey": additions[0]}],
        }
        for candidate in (
            {"bundle": saved},
            {**edit, "layoutFields": [{"objectKey": "Task", "fieldKey": additions[1]}]},
        ):
            denied = await client.post(
                ROOT + "/plan", headers=case.admin_headers, json=candidate
            )
            assert denied.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, denied.text
        denied = await client.post(
            ROOT + "/plan", headers=case.member_headers, json=edit
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        prepared = await client.post(
            ROOT + "/plan", headers=case.admin_headers, json=edit
        )
        assert prepared.status_code == HTTPStatus.OK, prepared.text
        revision = prepared.json()
        response = await client.post(
            ROOT + "/publish",
            headers=case.admin_headers,
            json={
                **edit,
                "expectedRevision": revision["baseRevision"],
                "expectedSourceDigest": revision["sourceDigest"],
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        published = (await client.get(ROOT + "/export")).json()["bundle"]
        active_task = next(
            entity for entity in published["entities"] if entity["key"] == "Task"
        )
        assert active_task["fields"][additions[0]]["hidden"] is True
        protected = saved_task["fields"][protected_key]
        original = protected.copy()
        protected["hidden"] = not protected.get("hidden", False)
        denied = await client.post(
            ROOT + "/plan",
            headers=case.admin_headers,
            json={
                "bundle": saved,
                "layoutFields": [{"objectKey": "Task", "fieldKey": protected_key}],
            },
        )
        assert denied.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, denied.text
        saved_task["fields"][protected_key] = original
        template = next(
            entry
            for entry in saved["layouts"]
            if entry["entity"] == "Task" and entry["kind"] == "detail"
        )
        assert [
            item["field"] for item in template["taskListTemplates"]["inbox"]
        ] == additions
        template["taskListTemplates"]["inbox"] = []
        assert (
            await _publication(client, saved, case.admin_headers)
        ).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def test_published_field_immediately_updates_live_openapi_without_restart(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        before = await client.get("/api/openapi.json")
        assert before.status_code == HTTPStatus.OK, before.text
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        definition = next(
            item for item in bundle["entities"] if item["key"] == BUSINESS
        )
        definition["fields"]["code"] = {"type": "short_text"}
        saved = await _publication(client, bundle, case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text
        after = await client.get("/api/openapi.json")
        assert after.status_code == HTTPStatus.OK, after.text
        schema = after.json()["components"]["schemas"][f"MpEntity_{BUSINESS}_Record"]
        assert "code" in schema["properties"]["values"]["properties"]
        assert (
            before.json()["x-mp-projection-revision"]
            != after.json()["x-mp-projection-revision"]
        )
        assert after.headers["cache-control"] == "private, no-store"
        assert "cookie" in after.headers["vary"].lower()
        assert (await client.get("/openapi.json")).status_code == HTTPStatus.NOT_FOUND
        assert (await client.get("/api/docs")).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def test_live_schema_redacts_fields_and_refreshes_after_role_revocation() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        response = await client.get("/api/openapi.json", headers=case.member_headers)
        assert response.status_code == HTTPStatus.OK, response.text
        projected_schemas = response.json()["components"]["schemas"]
        assert all(
            '"secret"' not in json.dumps(schema)
            for name, schema in projected_schemas.items()
            if name.startswith("MpEntity_")
        )
        path = f"/api/records/{BUSINESS}/query"
        assert path in response.json()["paths"]
        assert f"/api/records/{BUSINESS}" not in response.json()["paths"]
        await assign_test_role(harness, case, enabled=False)
        revoked = await client.get("/api/openapi.json", headers=case.member_headers)
        assert revoked.status_code == HTTPStatus.OK
        assert path not in revoked.json()["paths"]
        # Administrator generation was not polluted by the preceding per-user result.
        admin = await client.get("/api/openapi.json")
        assert '"secret"' in admin.text

    run_http_scenario(scenario)


def test_navigation_and_localization_publish_together_but_are_projected_per_user(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        definition = next(
            entity for entity in bundle["entities"] if entity["key"] == BUSINESS
        )
        definition.setdefault("ui", {}).setdefault("navigation", {})["visible"] = False
        parent, child, section, empty, link = (str(uuid4()) for _ in range(5))
        bundle["navigation"] = [
            {
                "id": parent,
                "parentId": None,
                "kind": "folder",
                "label": "Business",
                "icon": "briefcase",
                "color": "#F59E0B",
            },
            {
                "id": child,
                "parentId": parent,
                "kind": "object",
                "label": "Entries",
                "objectKey": BUSINESS,
            },
        ]
        bundle["navigation"].extend(
            [
                {"id": section, "parentId": None, "kind": "section", "label": "CRM"},
                {"id": empty, "parentId": None, "kind": "section", "label": "Empty"},
                {
                    "id": link,
                    "parentId": None,
                    "kind": "link",
                    "label": "Calendar",
                    "target": "/calendar",
                },
            ]
        )
        bundle["translations"] = {
            "en": {
                "common": {"ui.save": "Save"},
                "entities": {
                    BUSINESS: {
                        "singular": "Entry",
                        "plural": "Entries",
                        "fields": {"name": "Name", "secret": "Secret salary"},
                    }
                },
            }
        }
        marker = "mp-crm-resource-input-marker"
        for entry, message in (
            (
                {
                    "id": link,
                    "parentId": None,
                    "kind": "link",
                    "label": "Calendar",
                    "target": {"value": marker},
                    "icon": None,
                },
                "Navigation target is invalid",
            ),
            (
                {
                    "id": child,
                    "parentId": None,
                    "kind": "object",
                    "label": "Entries",
                    "objectKey": {"value": marker},
                    "icon": None,
                },
                "Navigation references an unknown entity",
            ),
        ):
            malformed = bundle | {"navigation": [entry]}
            rejected = await client.post(
                ROOT + "/plan", headers=case.admin_headers, json={"bundle": malformed}
            )
            assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
            error = rejected.json()["error"]
            assert error["code"] == "CONFIGURATION_INVALID"
            assert error["message"] == message
            assert error["correlationId"] == rejected.headers["X-Request-ID"]
            assert "details" not in error
            assert marker not in rejected.text

        result = await _publication(client, bundle, case.admin_headers)
        assert result.status_code == HTTPStatus.OK, result.text
        no_grant = await client.get("/api/ui/navigation", headers=case.member_headers)
        assert no_grant.status_code == HTTPStatus.OK
        assert [item["id"] for item in no_grant.json()["entries"]] == [
            section,
            empty,
            link,
        ]
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        visible = await client.get("/api/ui/navigation", headers=case.member_headers)
        assert [item["id"] for item in visible.json()["entries"]] == [
            parent,
            child,
            section,
            empty,
            link,
        ]
        assert visible.json()["entries"][0]["icon"] == "briefcase"
        assert visible.json()["entries"][0]["color"] == "#f59e0b"
        translated = await client.get(
            "/api/ui/translations/en", headers=case.member_headers
        )
        assert translated.status_code == HTTPStatus.OK
        assert '"secret"' not in translated.text
        assert "Secret salary" not in translated.text
        assert translated.json()["common"]["ui.save"] == "Save"

    run_http_scenario(scenario)


def test_failing_schema_and_resource_publication_cannot_partially_activate(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        exported = (await client.get(ROOT + "/export")).json()
        bundle = exported["bundle"]
        definition = next(
            item for item in bundle["entities"] if item["key"] == BUSINESS
        )
        del definition["fields"]["priority"]
        bundle["navigation"] = []
        failed = await client.post(
            ROOT + "/plan", headers=case.admin_headers, json={"bundle": bundle}
        )
        assert failed.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        after = (await client.get(ROOT + "/export")).json()
        assert after["revision"] == exported["revision"]
        assert after["bundle"]["navigation"] is None
        assert not await asyncio.to_thread(lambda: list(tmp_path.iterdir()))

    run_http_scenario(scenario)


def test_object_archive_restore_and_shared_custom_enum_option(tmp_path: Path) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        definition = next(
            item for item in bundle["entities"] if item["key"] == BUSINESS
        )
        definition["fields"]["stage"] = {
            "type": "enum",
            "config": {"options": ["open"], "allowCustomOptions": True},
        }
        published = await _publication(client, bundle, case.admin_headers)
        assert published.status_code == HTTPStatus.OK, published.text

        metadata = await client.get(
            f"/api/metadata/objects/{BUSINESS}", headers=case.member_headers
        )
        assert metadata.status_code == HTTPStatus.FORBIDDEN
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "update", "all"),
            Permission(BUSINESS, "update", "all", "stage"),
        )
        await assign_test_role(harness, case)
        metadata = await client.get(
            f"/api/metadata/objects/{BUSINESS}", headers=case.member_headers
        )
        model_revision = metadata.json()["modelRevision"]
        option_path = f"/api/records/{BUSINESS}/fields/stage/options"
        first = await client.post(
            option_path,
            headers=case.member_headers,
            json={"modelRevision": model_revision, "label": "In review"},
        )
        assert first.status_code == HTTPStatus.CREATED, first.text
        refreshed = await client.get(
            f"/api/metadata/objects/{BUSINESS}", headers=case.member_headers
        )
        repeated = await client.post(
            option_path,
            headers=case.member_headers,
            json={
                "modelRevision": refreshed.json()["modelRevision"],
                "label": " in REVIEW ",
            },
        )
        assert repeated.status_code == HTTPStatus.CREATED, repeated.text
        assert repeated.json() == first.json()
        exported = (await client.get(ROOT + "/export")).json()["bundle"]
        definition = next(
            item for item in exported["entities"] if item["key"] == BUSINESS
        )
        options = definition["fields"]["stage"]["config"]["options"]
        labels = [item if isinstance(item, str) else item["label"] for item in options]
        assert labels.count("In review") == 1
        assert options[0] == "open"

        definition["archived"] = True
        archived = await _publication(client, exported, case.admin_headers)
        assert archived.status_code == HTTPStatus.OK, archived.text
        assert (
            await client.get(
                f"/api/metadata/objects/{BUSINESS}", headers=case.admin_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN
        archived_export = (await client.get(ROOT + "/export")).json()["bundle"]
        archived_definition = next(
            item for item in archived_export["entities"] if item["key"] == BUSINESS
        )
        archived_definition["archived"] = False
        restored = await _publication(client, archived_export, case.admin_headers)
        assert restored.status_code == HTTPStatus.OK, restored.text
        assert (
            await client.get(
                f"/api/metadata/objects/{BUSINESS}", headers=case.admin_headers
            )
        ).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def test_openapi_and_editor_do_not_allow_anonymous_access() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        for path in (
            "/api/openapi.json",
            "/api/docs",
            ROOT + "/editor",
            ROOT + "/export",
        ):
            response = await client.get(path)
            assert response.status_code == HTTPStatus.UNAUTHORIZED, (
                path,
                response.text,
            )

    run_http_scenario(scenario)


def test_date_presentation_config_survives_publication(tmp_path: Path) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        definition = next(
            item for item in bundle["entities"] if item["key"] == BUSINESS
        )
        config = {"displayFormat": "dd mmmm yyyy, HH:mm", "relativeDisplay": True}
        definition["fields"]["startsAt"] = {"type": "datetime", "config": config}
        saved = await _publication(client, bundle, case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text
        metadata = await client.get(f"/api/metadata/objects/{BUSINESS}")
        assert metadata.is_success, metadata.text
        field = next(
            item for item in metadata.json()["fields"] if item["key"] == "startsAt"
        )
        assert field["config"] == config
        exported = (await client.get(ROOT + "/export")).json()["bundle"]
        persisted = next(
            item for item in exported["entities"] if item["key"] == BUSINESS
        )
        assert persisted["fields"]["startsAt"]["config"] == config

    run_http_scenario(scenario)
