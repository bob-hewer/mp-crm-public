"""A called form supplies artists and song titles for an atomic linked order."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import WorkerHost
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_calls_postgres import graph
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def schema(key: str, **links: tuple[str, bool]) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": key,
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            **{
                field: {"type": "relation_many" if many else "relation"}
                for field, (_, many) in links.items()
            },
        },
        "relations": {
            field: {
                "kind": "many_to_many" if many else "many_to_one",
                "sourceField": field,
                "target": target,
            }
            for field, (target, many) in links.items()
        },
    }


def create(key: str, values: dict[str, object]) -> dict[str, object]:
    return {
        "id": key.lower(),
        "kind": "create",
        "label": key,
        "config": {"objectKey": key, "values": values},
    }


def ref(path: str) -> dict[str, str]:
    return {"$ref": path}


def test_called_form_creates_linked_order_in_one_worker_transaction() -> None:  # noqa: PLR0915 - full order workflow scenario
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(
            harness,
            [
                schema("Artist"),
                schema("OrderContact"),
                schema("Song", artists=("Artist", True)),
                schema("Project", song=("Song", False)),
                schema(
                    "Order", projects=("Project", True), contact=("OrderContact", False)
                ),
            ],
        )
        writer = await harness.container.get(RecordWriter)
        artist = await writer.create("Artist", {"name": "Artist A"})
        contact = await writer.create("OrderContact", {"name": "Client C"})
        service = await harness.container.get(WorkflowAdministration)
        child, parent = uuid4(), uuid4()
        form: dict[str, object] = {
            "id": "form",
            "kind": "form",
            "label": "Order details",
            "config": {
                "title": "Order details",
                "delivery": "inline",
                "assigneeId": str(admin.id),
                "fields": [
                    {
                        "key": "contact",
                        "kind": "relation",
                        "label": "Contact",
                        "allowedObjects": ["OrderContact"],
                    },
                    {
                        "key": "songs",
                        "kind": "collection",
                        "label": "Songs",
                        "columns": [
                            {
                                "key": "artists",
                                "kind": "relation_many",
                                "label": "Artists",
                                "allowedObjects": ["Artist"],
                            },
                            {"key": "title", "kind": "short_text", "label": "Title"},
                        ],
                    },
                ],
            },
        }
        each: dict[str, object] = {
            "id": "projects",
            "kind": "foreach",
            "label": "Create projects",
            "config": {"items": ref("steps.form.songs")},
            "body": graph(
                create(
                    "Song", {"name": ref("item.title"), "artists": ref("item.artists")}
                ),
                create(
                    "Project", {"name": ref("item.title"), "song": ref("steps.song.id")}
                ),
                {
                    "id": "end",
                    "kind": "end",
                    "label": "Project ID",
                    "config": {"result": ref("steps.project.id")},
                },
            ),
        }
        await service.save(
            admin.id,
            child,
            0,
            "Make order",
            {
                "name": "Make order",
                "trigger": {"kind": "subworkflow"},
                "graph": graph(
                    form,
                    each,
                    create(
                        "Order",
                        {
                            "name": "New order",
                            "projects": ref("steps.projects"),
                            "contact": ref("steps.form.contact"),
                        },
                    ),
                ),
            },
        )
        await service.publish(admin.id, child, 1)
        await service.save(
            admin.id,
            parent,
            0,
            "Start",
            {
                "name": "Start",
                "trigger": {"kind": "action"},
                "graph": graph(
                    {
                        "id": "child",
                        "kind": "call",
                        "label": "Make order",
                        "config": {"workflowId": str(child), "mode": "inputs"},
                    }
                ),
            },
        )
        await service.publish(admin.id, parent, 1)
        runs = await harness.container.get(WorkflowExecutions)
        worker = await harness.container.get(WorkerHost)
        run = await runs.invoke(admin.id, parent, "order", {})
        await finish(worker)
        tasks = await harness.container.get(WorkflowHumanTasks)
        (wait,) = await tasks.inline_pending(admin.id)
        await tasks.resolve(
            admin.id,
            wait.id,
            {
                "contact": str(contact.id),
                "songs": [
                    {"artists": [str(artist.id)], "title": title}
                    for title in ("Song A", "Song B")
                ],
            },
        )
        await finish(worker)
        result = await runs.get(admin.id, run.id)
        assert result["status"] == "succeeded"
        steps = result["steps"]
        assert is_object_array(steps)
        (form_step,) = [
            step for step in steps if is_string_object(step) and step["kind"] == "form"
        ]
        assert is_string_object(form_step["output"])
        assert form_step["output"]["contact"] == str(contact.id)
        effects = [
            step
            for step in steps
            if is_string_object(step) and step["kind"] == "create"
        ]
        assert len({step["jobId"] for step in effects}) == 1
        songs: list[str] = []
        projects: list[str] = []
        for step in effects:
            record = step["output"]
            assert is_string_object(record)
            values = record["values"]
            assert is_string_object(values)
            if record["objectKey"] == "Song":
                assert values["artists"] == [str(artist.id)]
                songs.append(str(record["id"]))
            elif record["objectKey"] == "Project":
                assert values["song"] == songs[-1]
                projects.append(str(record["id"]))
            else:
                assert record["objectKey"] == "Order"
                assert values["contact"] == str(contact.id)
                links = values["projects"]
                assert is_object_array(links)
                assert sorted(map(str, links)) == sorted(projects)
        assert len(effects) == len(songs) + len(projects) + 1
        assert len(songs) == len(projects) == len(("Song A", "Song B"))

    run_identity_scenario(scenario)
