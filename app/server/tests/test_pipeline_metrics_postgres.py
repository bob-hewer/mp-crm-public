"""Independent visit facts exercise repeated entry, incomplete history and ACL."""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import delete

from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.orm.pipelines import history
from mp_crm.pipelines.administration import PipelineAdministration
from mp_crm.pipelines.models import PipelineConfiguration
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_pipelines import document
from tests.test_pipelines_postgres import OBJECT, revision

if TYPE_CHECKING:
    from uuid import UUID

    import httpx

    from tests.test_access_postgres import Case
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ROOT = f"/api/analytics/{OBJECT}/pipeline"
START = datetime(2026, 10, 10, tzinfo=UTC)
SNAPSHOT = START + timedelta(seconds=70)
VISIBLE_RECORDS = 3
TRACKED_RECORDS = 2


async def fixture(
    client: httpx.AsyncClient, harness: IdentityHarness
) -> tuple[Case, PipelineConfiguration, dict[str, UUID]]:
    case = await setup_access_scenario(client, harness)
    source = document()
    cast("dict[str,object]", source["fields"])["owner"] = {"type": "relation"}
    source["relations"] = {
        "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"}
    }
    source["access"] = {"ownerField": "owner"}
    await apply_test_definitions(harness, [source])
    admin = await harness.container.get(PipelineAdministration)
    response = await admin.activate(case.admin_id, OBJECT, None)
    config = PipelineConfiguration.model_validate(
        {key: value for key, value in response.items() if key != "revision"}
    )
    pipeline = config.default
    work = next(stage for stage in pipeline.stages if stage.role == "normal")
    commands = await harness.container.get(AuthorizedRecordCommands)
    records: dict[str, UUID] = {}
    for name in ("mine", "baseline", "missing", "foreign"):
        result = await commands.create(
            case.admin_id,
            OBJECT,
            RecordCreate(
                await revision(harness, case.admin_id),
                {
                    "name": name,
                    "owner": str(
                        case.admin_id if name == "foreign" else case.member_id
                    ),
                },
            ),
        )
        records[name] = result.id
    facts: list[dict[str, object]] = []
    for name, seconds, stage_id, source_kind, from_stage in (
        ("mine", 0, pipeline.start.id, "create", None),
        ("mine", 10, work.id, "transition", pipeline.start.id),
        ("mine", 20, pipeline.start.id, "transition", work.id),
        ("mine", 40, work.id, "transition", pipeline.start.id),
        ("baseline", 30, work.id, "activation", None),
        ("foreign", 0, work.id, "create", None),
    ):
        facts.append(
            {
                "id": uuid4(),
                "object_key": OBJECT,
                "record_id": records[name],
                "pipeline_id": pipeline.id,
                "from_stage_id": from_stage,
                "to_stage_id": stage_id,
                "transition_id": uuid4() if source_kind == "transition" else None,
                "entered_at": START + timedelta(seconds=seconds),
                "duration_seconds": 0,
                "actor_id": case.admin_id,
                "source": source_kind,
            }
        )
    async with harness.database.engine.begin() as connection:
        await connection.execute(delete(history).where(history.c.object_key == OBJECT))
        await connection.execute(history.insert(), facts)
    await permission_rules(harness, case, Permission(OBJECT, "read", "own"))
    await assign_test_role(harness, case)
    return case, config, records


def body(response: httpx.Response) -> dict[str, object]:
    assert response.status_code == HTTPStatus.OK, response.text
    return cast("dict[str,object]", response.json())


def test_reentry_open_intervals_baselines_cohorts_and_stable_stage_ids() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case, config, records = await fixture(client, harness)
        pipeline = config.default
        work = next(stage for stage in pipeline.stages if stage.role == "normal")
        query: dict[str, object] = {
            "pipelineId": str(pipeline.id),
            "operation": "stage_duration_total",
            "groupByStage": True,
        }
        with patch(
            "mp_crm.presentation.pipeline_metric_queries.pipeline_snapshot",
            return_value=SNAPSHOT,
        ):
            result = body(
                await client.post(ROOT, headers=case.member_headers, json=query)
            )
            rows = {
                str(item["group"]): item
                for item in cast("list[dict[str,object]]", result["items"])
            }
            assert Decimal(str(rows[str(pipeline.start.id)]["value"])) == Decimal(30)
            assert Decimal(str(rows[str(work.id)]["value"])) == Decimal(40)
            assert rows[str(work.id)]["unknownVisits"] == 1
            assert result["recordCount"] == VISIBLE_RECORDS
            assert result["trackedRecords"] == TRACKED_RECORDS
            assert result["baselineRecords"] == 1
            assert result["historyComplete"] is False
            scope = {"objectKey": OBJECT, "recordId": str(records["mine"])}
            average = body(
                await client.post(
                    ROOT,
                    headers=case.member_headers,
                    json=query
                    | {
                        "operation": "stage_duration_avg",
                        "groupByStage": False,
                        "scope": scope,
                    },
                )
            )
            assert Decimal(
                str(cast("list[dict[str,object]]", average["items"])[0]["value"])
            ) == Decimal("17.5")
            transitions = body(
                await client.post(
                    ROOT,
                    headers=case.member_headers,
                    json=query
                    | {
                        "operation": "transition_count",
                        "groupByStage": False,
                        "scope": scope,
                    },
                )
            )
            assert (
                cast("list[dict[str,object]]", transitions["items"])[0]["value"] == "3"
            )
            cohort = body(
                await client.post(
                    ROOT,
                    headers=case.member_headers,
                    json=query
                    | {
                        "groupByStage": False,
                        "scope": scope,
                        "from": "2026-10-10T03:00:20+03:00",
                        "to": "2026-10-10T00:00:40Z",
                    },
                )
            )
            assert Decimal(
                str(cast("list[dict[str,object]]", cohort["items"])[0]["value"])
            ) == Decimal(20)
            assert (
                cast("dict[str,object]", cohort["cohort"])["from"]
                == "2026-10-10T00:00:20+00:00"
            )
            # Current labels and ordering decorate stable history identities only.
            changed = config.model_copy(
                update={
                    "pipelines": (
                        pipeline.model_copy(
                            update={
                                "stages": tuple(
                                    stage.model_copy(
                                        update={"label": "Renamed", "order": 99}
                                    )
                                    if stage.id == work.id
                                    else stage
                                    for stage in pipeline.stages
                                )
                            }
                        ),
                    )
                }
            )
            await (await harness.container.get(PipelineAdministration)).put(
                case.admin_id, OBJECT, changed, 1
            )
            renamed = body(
                await client.post(ROOT, headers=case.member_headers, json=query)
            )
            assert renamed["items"] == result["items"]
            assert (
                cast("dict[str,str]", renamed["stageLabels"])[str(work.id)] == "Renamed"
            )

    run_http_scenario(scenario)


def test_zero_duration_average_uses_plain_decimal_wire_value() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case, config, records = await fixture(client, harness)
        at_entry = START + timedelta(seconds=40)
        with patch(
            "mp_crm.presentation.pipeline_metric_queries.pipeline_snapshot",
            return_value=at_entry,
        ):
            response = body(
                await client.post(
                    ROOT,
                    headers=case.member_headers,
                    json={
                        "pipelineId": str(config.default.id),
                        "operation": "stage_duration_avg",
                        "from": at_entry.isoformat(),
                        "scope": {
                            "objectKey": OBJECT,
                            "recordId": str(records["mine"]),
                        },
                    },
                )
            )
        value = cast("list[dict[str, object]]", response["items"])[0]["value"]
        assert isinstance(value, str)
        assert re.fullmatch(r"0(?:\.0+)?", value), value
        assert Decimal(value) == 0

    run_http_scenario(scenario)


def test_missing_history_is_null_and_field_filters_cannot_probe_hidden_stages() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case, config, records = await fixture(client, harness)
        query: dict[str, object] = {
            "pipelineId": str(config.default.id),
            "operation": "stage_duration_total",
        }
        with patch(
            "mp_crm.presentation.pipeline_metric_queries.pipeline_snapshot",
            return_value=SNAPSHOT,
        ):
            for name in ("baseline", "missing"):
                result = body(
                    await client.post(
                        ROOT,
                        headers=case.member_headers,
                        json=query
                        | {
                            "scope": {
                                "objectKey": OBJECT,
                                "recordId": str(records[name]),
                            }
                        },
                    )
                )
                assert (
                    cast("list[dict[str,object]]", result["items"])[0]["value"] is None
                )
                assert result["historyComplete"] is False
            baseline_count = body(
                await client.post(
                    ROOT,
                    headers=case.member_headers,
                    json=query
                    | {
                        "operation": "transition_count",
                        "scope": {
                            "objectKey": OBJECT,
                            "recordId": str(records["baseline"]),
                        },
                    },
                )
            )
            assert (
                cast("list[dict[str,object]]", baseline_count["items"])[0]["value"]
                is None
            )
            empty = body(
                await client.post(
                    ROOT,
                    headers=case.member_headers,
                    json=query
                    | {
                        "operation": "transition_count",
                        "scope": {
                            "objectKey": OBJECT,
                            "recordId": str(records["mine"]),
                        },
                        "to": START.isoformat(),
                    },
                )
            )
            assert cast("list[dict[str,object]]", empty["items"])[0]["value"] == "0"
            assert empty["historyComplete"] is True
            unauthorized = await client.post(
                ROOT,
                headers=case.member_headers,
                json=query
                | {"scope": {"objectKey": OBJECT, "recordId": str(records["foreign"])}},
            )
            assert unauthorized.status_code == HTTPStatus.NOT_FOUND
            await permission_rules(
                harness,
                case,
                Permission(OBJECT, "read", "own"),
                Permission(OBJECT, "read", "denied", "status"),
            )
            denied = await client.post(
                ROOT,
                headers=case.member_headers,
                json=query | {"operation": "transition_count"},
            )
            assert denied.status_code == HTTPStatus.FORBIDDEN
            probe = await client.post(
                ROOT,
                headers=case.member_headers,
                json=query
                | {"filters": [{"field": "status", "op": "eq", "value": "new"}]},
            )
            assert probe.status_code == HTTPStatus.FORBIDDEN
            naive = await client.post(
                ROOT,
                headers=case.admin_headers,
                json=query | {"from": "2026-10-10T00:00:00"},
            )
            assert naive.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    run_http_scenario(scenario)


def test_metrics_read_more_than_the_bounded_record_history_preview() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case, config, records = await fixture(client, harness)
        pipeline = config.default
        work = next(stage for stage in pipeline.stages if stage.role == "normal")
        transitions = 2000
        facts = [
            {
                "id": uuid4(),
                "object_key": OBJECT,
                "record_id": records["mine"],
                "pipeline_id": pipeline.id,
                "from_stage_id": None
                if index == 0
                else pipeline.start.id
                if index % 2
                else work.id,
                "to_stage_id": pipeline.start.id if index % 2 == 0 else work.id,
                "transition_id": None if index == 0 else uuid4(),
                "entered_at": START + timedelta(seconds=index),
                "duration_seconds": 0,
                "actor_id": case.admin_id,
                "source": "create" if index == 0 else "transition",
            }
            for index in range(transitions + 1)
        ]
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                delete(history).where(history.c.record_id == records["mine"])
            )
            await connection.execute(history.insert(), facts)
        with patch(
            "mp_crm.presentation.pipeline_metric_queries.pipeline_snapshot",
            return_value=START + timedelta(seconds=5000),
        ):
            response = body(
                await client.post(
                    ROOT,
                    headers=case.member_headers,
                    json={
                        "pipelineId": str(pipeline.id),
                        "operation": "transition_count",
                        "scope": {
                            "objectKey": OBJECT,
                            "recordId": str(records["mine"]),
                        },
                    },
                )
            )
            rows = cast("list[dict[str,object]]", response["items"])
            assert len(rows) == 1
            assert rows[0]["value"] == str(transitions)
            assert rows[0]["rows"] == transitions + 1

    run_http_scenario(scenario)
