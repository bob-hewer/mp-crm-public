"""Entry assignments share the real record/relations/calculation transaction."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.options.errors import OptionUnavailableError
from mp_crm.orm.execution.tables import audit
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.pipelines.administration import PipelineAdministration
from mp_crm.pipelines.errors import PipelineRequirementsError
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.records.errors import ValueValidationError, VersionConflictError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from tests.replay_support import replay_key
from tests.test_access_postgres import Case, assign_test_role, permission_rules
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_available_options_postgres import effects
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_metadata_prototypes_postgres import publish_definitions
from tests.test_option_catalog_runtime_postgres import exported
from tests.test_pipelines import document
from tests.test_pipelines_postgres import OBJECT, revision

if TYPE_CHECKING:
    import httpx

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ENTRY_FACTS = 2
EFFECT_AMOUNT = 15
EFFECT_SCORE = 30
CHANGED_AMOUNT = 16
CONFIGURED_REVISION = 2
NEXT_REVISION = 3


async def relation_value(
    harness: IdentityHarness, actor: UUID, record_id: UUID, field: str
) -> object:
    relations = await harness.container.get(AuthorizedRelations)

    async def operation() -> object:
        return await relations.field_value(actor, OBJECT, record_id, field)

    return await (await harness.container.get(IUnitOfWork)).execute(
        operation, read=True
    )


async def configured(
    harness: IdentityHarness, *, blocked: bool = False, actor_id: UUID | None = None
) -> tuple[UUID, UUID, PipelineAdministration, PipelineConfiguration]:
    actor = (
        await harness.bootstrap()
        if actor_id is None
        else await (await harness.container.get(RecordReader)).get("User", actor_id)
    )
    other = await (await harness.container.get(UserAdministration)).create(
        actor.id,
        email="assignee@example.com",
        display_name="Assignee",
        password=password_value(),
    )
    source = document()
    fields = cast("dict[str, object]", source["fields"])
    fields.update(
        {
            "closedAt": {"type": "datetime"},
            "openedOn": {"type": "date"},
            "score": {
                "type": "integer",
                "formula": {"enabled": True, "expression": "amount * 2"},
            },
            "owner": {"type": "relation"},
            "assignedBy": {"type": "relation"},
            "watchers": {"type": "relation_many"},
            "tags": {"type": "string_array"},
            "obsolete": {"type": "short_text"},
        }
    )
    if blocked:
        fields["reason"] = {
            "type": "short_text",
            "rules": {"editable": [{"field": "amount", "op": "gte", "value": 5}]},
        }
    source["relations"] = {
        key: {"kind": "many_to_one", "sourceField": key, "target": "User"}
        for key in ("owner", "assignedBy")
    }
    source["relations"]["watchers"] = {
        "kind": "many_to_many",
        "sourceField": "watchers",
        "target": "User",
    }
    source["access"] = {"ownerField": "owner"}
    await apply_test_definitions(harness, [source])
    service = await harness.container.get(PipelineAdministration)
    state = await service.activate(actor.id, OBJECT, None)
    raw = {key: value for key, value in state.items() if key != "revision"}
    model = cast("list[dict[str, object]]", raw["pipelines"])[0]
    stages = cast("list[dict[str, object]]", model["stages"])
    start = next(item for item in stages if item["role"] == "start")
    start["effects"] = [{"field": "openedOn", "kind": "now"}]
    work = next(item for item in stages if item["role"] == "normal")
    work["effects"] = [
        {"field": "amount", "kind": "set", "value": 10},
        {"field": "reason", "kind": "clear"},
        {"field": "closedAt", "kind": "now"},
        {"field": "owner", "kind": "set", "value": str(other.id)},
        {"field": "assignedBy", "kind": "actor"},
        {"field": "watchers", "kind": "set", "value": [str(other.id), str(actor.id)]},
        {"field": "tags", "kind": "clear"},
        {"field": "obsolete", "kind": "clear"},
    ]
    work["requiredFields"] = ["owner", "assignedBy", "amount", "reason"]
    work["conditions"] = [{"field": "score", "op": "gte", "value": 30}]
    edge = next(
        item
        for item in cast("list[dict[str, object]]", model["transitions"])
        if item["toStageId"] == work["id"]
    )
    edge["effects"] = [
        {"field": "amount", "kind": "set", "value": 15},
        {"field": "reason", "kind": "set", "value": "Applied"},
    ]
    config = PipelineConfiguration.model_validate(raw)
    await service.put(actor.id, OBJECT, config, cast("int", state["revision"]))
    return actor.id, other.id, service, config


def test_exit_and_entry_fields_are_requested_together_and_saved_atomically() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, config = await configured(harness)
        raw = config.model_dump(mode="json", by_alias=True)
        stages = raw["pipelines"][0]["stages"]
        work = next(stage for stage in stages if stage["role"] == "normal")
        final = next(stage for stage in stages if stage["role"] == "success")
        work["exitRequiredFields"] = ["obsolete"]
        final["requiredFields"] = ["tags"]
        await service.put(
            actor,
            OBJECT,
            PipelineConfiguration.model_validate(raw),
            CONFIGURED_REVISION,
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        record = await commands.create(
            actor,
            OBJECT,
            RecordCreate(await revision(harness, actor), {"name": "Mix", "amount": 2}),
        )
        record = await commands.update(
            actor,
            OBJECT,
            record.id,
            RecordPatch(record.version, record.model_revision, {"status": work["key"]}),
        )
        with pytest.raises(PipelineRequirementsError) as rejected:
            await commands.update(
                actor,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version, record.model_revision, {"status": final["key"]}
                ),
            )
        assert rejected.value.details["fields"] == ["obsolete", "tags"]
        assert rejected.value.details["fieldOrigins"] == {
            "obsolete": [{"direction": "exit", "stage": work["label"]}],
            "tags": [{"direction": "entry", "stage": final["label"]}],
        }
        closed = await commands.update(
            actor,
            OBJECT,
            record.id,
            RecordPatch(
                record.version,
                record.model_revision,
                {"status": final["key"], "obsolete": "export.wav", "tags": ["master"]},
            ),
        )
        assert closed.version == record.version + 1
        assert closed.values["status"] == final["key"]
        assert closed.values["obsolete"] == "export.wav"

    run_identity_scenario(scenario)


def test_atomic_effects_calculations_assignment_and_noop() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, other, service, config = await configured(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        work = next(item for item in config.default.stages if item.role == "normal")
        created = await commands.create(
            actor,
            OBJECT,
            RecordCreate(
                await revision(harness, actor),
                {"name": "Public", "amount": 2, "tags": ["Old"], "obsolete": "Remove"},
            ),
        )
        assert created.values["openedOn"] is not None
        updated = await commands.update(
            actor,
            OBJECT,
            created.id,
            RecordPatch(
                created.version,
                created.model_revision,
                {"status": work.key, "amount": 4, "reason": "Input"},
            ),
        )
        assert updated.version == created.version + 1
        assert updated.values["amount"] == EFFECT_AMOUNT
        assert updated.values["score"] == EFFECT_SCORE
        assert updated.values["reason"] == "Applied"
        assert updated.values["tags"] == ()
        assert updated.values["obsolete"] is None
        assert isinstance(updated.values["closedAt"], datetime)
        assert updated.values["closedAt"] == updated.values["stageEnteredAt"]
        assert await relation_value(harness, actor, created.id, "owner") == str(other)
        assert await relation_value(harness, actor, created.id, "assignedBy") == str(
            actor
        )
        assert set(
            cast(
                "list[str]",
                await relation_value(harness, actor, created.id, "watchers"),
            )
        ) == {str(other), str(actor)}
        async with harness.database.engine.connect() as connection:
            payload = await connection.scalar(
                select(audit.c.details_json)
                .where(
                    audit.c.event_type == "pipeline.transition",
                    audit.c.record_id == updated.id,
                )
                .order_by(audit.c.sequence.desc())
                .limit(1)
            )
        assert json.loads(str(payload))["after"]["values"]["score"] == EFFECT_SCORE
        baseline = await effects(harness)
        noop = await commands.update(
            actor,
            OBJECT,
            created.id,
            RecordPatch(updated.version, updated.model_revision, {"status": work.key}),
        )
        assert noop.version == updated.version
        assert noop.values["closedAt"] == updated.values["closedAt"]
        assert await effects(harness) == baseline
        assert (
            len(
                cast(
                    "list[object]",
                    (await service.record(actor, OBJECT, created.id))["history"],
                )
            )
            == ENTRY_FACTS
        )
        writer = await harness.container.get(RecordWriter)
        direct = await writer.create(
            OBJECT, {"name": "Direct", "amount": 1}, actor_id=actor
        )
        direct = await writer.update(
            OBJECT, direct.id, direct.version, {"status": work.key}, actor_id=actor
        )
        assert direct.values["score"] == EFFECT_SCORE
        assert await relation_value(harness, actor, direct.id, "owner") == str(other)

    run_identity_scenario(scenario)


def test_implicit_reopen_applies_stage_effects_and_operation_zone_atomically() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, config = await configured(harness)
        raw = config.model_dump(mode="json", by_alias=True)
        model = cast("list[dict[str, object]]", raw["pipelines"])[0]
        start = next(
            item
            for item in cast("list[dict[str, object]]", model["stages"])
            if item["role"] == "start"
        )
        start["requiredFields"] = ["reason"]
        start["effects"] = [
            {"field": "openedOn", "kind": "now"},
            {"field": "closedAt", "kind": "now"},
        ]
        config = PipelineConfiguration.model_validate(raw)
        await service.put(actor, OBJECT, config, CONFIGURED_REVISION)
        commands = await harness.container.get(AuthorizedRecordCommands)
        row = await commands.create(
            actor,
            OBJECT,
            RecordCreate(
                await revision(harness, actor),
                {"name": "Reopen", "amount": 1, "reason": "Ready"},
            ),
        )
        final = next(item for item in config.default.stages if item.role == "success")
        row = await commands.update(
            actor,
            OBJECT,
            row.id,
            RecordPatch(row.version, row.model_revision, {"status": final.key}),
        )
        row = await commands.update(
            actor,
            OBJECT,
            row.id,
            RecordPatch(row.version, row.model_revision, {"reason": None}),
        )
        baseline = await effects(harness)
        with pytest.raises(PipelineRequirementsError):
            await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(
                    row.version,
                    row.model_revision,
                    {"status": config.default.start.key},
                ),
            )
        assert await effects(harness) == baseline
        instant = "2030-01-01T21:30:00+00:00"
        with patch("mp_crm.pipelines.runtime.entry_timestamp", return_value=instant):
            reopened = await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(
                    row.version,
                    row.model_revision,
                    {"status": config.default.start.key, "reason": "Ready"},
                    time_zone="Europe/Moscow",
                ),
            )
        assert reopened.version == row.version + 1
        assert str(reopened.values["openedOn"]) == "2030-01-02"
        assert reopened.values["closedAt"] == datetime.fromisoformat(instant)
        assert reopened.values["closedAt"] == reopened.values["stageEnteredAt"]
        history = cast(
            "list[dict[str, object]]",
            (await service.record(actor, OBJECT, row.id))["history"],
        )
        assert history[0]["transitionId"] is None
        assert history[0]["toStageId"] == str(config.default.start.id)

    run_identity_scenario(scenario)


def test_clear_effect_materializes_null_computed_dependent_with_native_type() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, config = await configured(harness)
        raw = config.model_dump(mode="json", by_alias=True)
        model = cast("list[dict[str, object]]", raw["pipelines"])[0]
        final = next(
            item
            for item in cast("list[dict[str, object]]", model["stages"])
            if item["role"] == "success"
        )
        final["effects"] = [{"field": "amount", "kind": "clear"}]
        config = PipelineConfiguration.model_validate(raw)
        await service.put(actor, OBJECT, config, CONFIGURED_REVISION)
        commands = await harness.container.get(AuthorizedRecordCommands)
        row = await commands.create(
            actor,
            OBJECT,
            RecordCreate(
                await revision(harness, actor), {"name": "Clear", "amount": 1}
            ),
        )
        assert row.values["score"] is not None
        final_stage = next(
            item for item in config.default.stages if item.role == "success"
        )
        updated = await commands.update(
            actor,
            OBJECT,
            row.id,
            RecordPatch(row.version, row.model_revision, {"status": final_stage.key}),
        )
        assert updated.version == row.version + 1
        assert updated.values["amount"] is None
        assert updated.values["score"] is None
        persisted = await (await harness.container.get(RecordReader)).get(
            OBJECT, row.id
        )
        assert persisted.version == updated.version
        assert persisted.values["amount"] is None
        assert persisted.values["score"] is None
        async with harness.database.engine.connect() as connection:
            details = await connection.scalar(
                select(audit.c.details_json)
                .where(
                    audit.c.event_type == "pipeline.transition",
                    audit.c.record_id == row.id,
                )
                .order_by(audit.c.sequence.desc())
                .limit(1)
            )
        assert json.loads(str(details))["after"]["values"]["score"] is None

    run_identity_scenario(scenario)


def test_http_effects_full_container_replay_and_internal_marker_projection() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, account = await login_client(client)
        actor, other, _, config = await configured(harness, actor_id=UUID(account.id))
        headers = {
            "X-CSRF-Token": csrf,
            "Idempotency-Key": replay_key("effect-create-replay"),
        }
        metadata = await client.get(f"/api/metadata/objects/{OBJECT}")
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        descriptor = next(
            field for field in metadata.json()["fields"] if field["key"] == "status"
        )
        assert "pipelinePolicyRevision" not in descriptor["config"]
        exported = await client.get("/api/admin/configuration/export")
        source = next(
            item
            for item in exported.json()["bundle"]["entities"]
            if item["key"] == OBJECT
        )
        assert "pipelinePolicyRevision" in source["fields"]["status"]["config"]
        payload = {
            "modelRevision": metadata.json()["modelRevision"],
            "values": {"name": "HTTP", "amount": 1},
        }
        first = await client.post(
            f"/api/records/{OBJECT}", headers=headers, json=payload
        )
        assert first.status_code == HTTPStatus.CREATED, first.text
        replay = await client.post(
            f"/api/records/{OBJECT}", headers=headers, json=payload
        )
        assert replay.json() == first.json()
        work = next(item for item in config.default.stages if item.role == "normal")
        changed = await client.patch(
            f"/api/records/{OBJECT}/{first.json()['id']}",
            headers={"X-CSRF-Token": csrf},
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "expectedVersion": first.json()["version"],
                "values": {"status": work.key, "reason": "Input", "amount": 2},
            },
        )
        assert changed.status_code == HTTPStatus.OK, changed.text
        assert changed.json()["values"]["score"] == EFFECT_SCORE
        assert await relation_value(
            harness, actor, UUID(first.json()["id"]), "owner"
        ) == str(other)

    run_http_scenario(scenario)


def test_mutated_internal_preparation_is_rejected_before_any_write() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, _, config = await configured(harness)
        writer = await harness.container.get(RecordWriter)
        record = await writer.create(
            OBJECT, {"name": "Prepared", "amount": 1}, actor_id=actor
        )
        target = next(
            stage for stage in config.default.stages if stage.role == "normal"
        )

        async def attempt() -> None:
            definition = await (await harness.container.get(Registry)).get(
                (await harness.container.get(SqlAlchemyUnitOfWork)).session, OBJECT
            )
            prepared = await writer.pipeline_preparation(
                actor, definition, record, {"status": target.key}
            )
            assert prepared is not None
            prepared.values["amount"] = 99
            await writer.update(
                OBJECT,
                record.id,
                record.version,
                {"status": target.key},
                actor_id=actor,
                pipeline_preparation=prepared,
            )

        baseline = await effects(harness)
        with pytest.raises(VersionConflictError, match="modified"):
            await (await harness.container.get(IUnitOfWork)).execute(attempt)
        assert await effects(harness) == baseline

    run_identity_scenario(scenario)


def test_pipeline_source_verification_precedes_owner_publication() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, config = await configured(harness)
        root = harness.settings.configuration_source_root
        assert root is not None
        before = await exported(harness)
        path = root / "metadata/pipelines" / f"{OBJECT}.json"
        initial = path.read_bytes()
        assert json.loads(initial) in cast(
            "list[object]", before.payload()["pipelines"]
        )
        model = config.default.model_copy(update={"name": "Archive proof"})
        candidate = config.model_copy(update={"pipelines": (model,)})
        with (
            patch(
                "mp_crm.resources.source_archive.FileSourceArchive.prepare",
                side_effect=ConfigurationUnavailableError,
            ),
            pytest.raises(ConfigurationUnavailableError),
        ):
            await service.put(actor, OBJECT, candidate, CONFIGURED_REVISION)
        assert path.read_bytes() == initial
        assert await exported(harness) == before
        assert (await service.get(actor, OBJECT))["revision"] == CONFIGURED_REVISION
        await service.put(actor, OBJECT, candidate, 2)
        assert (await service.get(actor, OBJECT))["revision"] == NEXT_REVISION
        assert json.loads(path.read_bytes()) in cast(
            "list[object]", (await exported(harness)).payload()["pipelines"]
        )

    run_identity_scenario(scenario)


def test_conditional_enum_effect_failure_rolls_back_all_composed_changes() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, config = await configured(harness)
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, OBJECT
            )
        document = json.loads(definition.snapshot)
        document["fields"]["choice"] = {
            "type": "enum",
            "config": {
                "options": ["a", "b"],
                "optionRules": [
                    {
                        "conditions": [{"field": "amount", "op": "gte", "value": 10}],
                        "optionKeys": ["b"],
                    }
                ],
            },
        }
        await publish_definitions(harness, actor, [document])
        raw = config.model_dump(mode="json", by_alias=True)
        model = cast("list[dict[str, object]]", raw["pipelines"])[0]
        work = next(
            item
            for item in cast("list[dict[str, object]]", model["stages"])
            if item["role"] == "normal"
        )
        cast("list[dict[str, object]]", work["effects"]).append(
            {"field": "choice", "kind": "set", "value": "a"}
        )
        await service.put(actor, OBJECT, PipelineConfiguration.model_validate(raw), 2)
        commands = await harness.container.get(AuthorizedRecordCommands)
        record = await commands.create(
            actor,
            OBJECT,
            RecordCreate(
                await revision(harness, actor), {"name": "Options", "amount": 1}
            ),
        )
        baseline = await effects(harness)
        owner = await relation_value(harness, actor, record.id, "owner")
        with pytest.raises(OptionUnavailableError) as rejected:
            await commands.update(
                actor,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version, record.model_revision, {"status": work["key"]}
                ),
            )
        assert rejected.value.details == {"field": "choice", "optionKeys": ["a"]}
        current = await (await harness.container.get(RecordReader)).get(
            OBJECT, record.id
        )
        assert current.version == record.version
        assert current.values["status"] == config.default.start.key
        assert await relation_value(harness, actor, record.id, "owner") == owner
        assert await relation_value(harness, actor, record.id, "watchers") == []
        assert await effects(harness) == baseline

    run_identity_scenario(scenario)


def test_effect_failure_rolls_back_relation_inputs_stage_versions_and_outbox() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, config = await configured(harness, blocked=True)
        commands = await harness.container.get(AuthorizedRecordCommands)
        created = await commands.create(
            actor,
            OBJECT,
            RecordCreate(
                await revision(harness, actor), {"name": "Before", "amount": 1}
            ),
        )
        work = next(item for item in config.default.stages if item.role == "normal")
        baseline = await effects(harness)
        owner = await relation_value(harness, actor, created.id, "owner")
        with pytest.raises(ValueValidationError):
            await commands.update(
                actor,
                OBJECT,
                created.id,
                RecordPatch(
                    created.version,
                    created.model_revision,
                    {
                        "name": "Must rollback",
                        "status": work.key,
                        "amount": 2,
                        "reason": "Input",
                    },
                ),
            )
        current = await (await harness.container.get(RecordReader)).get(
            OBJECT, created.id
        )
        assert current.version == created.version
        assert current.values["name"] == "Before"
        assert current.values["status"] == config.default.start.key
        assert current.values["closedAt"] is None
        assert await relation_value(harness, actor, created.id, "owner") == owner
        assert await effects(harness) == baseline
        assert (
            len(
                cast(
                    "list[object]",
                    (await service.record(actor, OBJECT, created.id))["history"],
                )
            )
            == 1
        )

    run_identity_scenario(scenario)


def test_concurrent_effect_transition_and_stale_retry() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, config = await configured(harness)
        writer = await harness.container.get(RecordWriter)
        record = await writer.create(
            OBJECT, {"name": "Race", "amount": 1}, actor_id=actor
        )
        work = next(item for item in config.default.stages if item.role == "normal")

        async def attempt() -> RecordResult:
            return await writer.update(
                OBJECT, record.id, record.version, {"status": work.key}, actor_id=actor
            )

        results = await asyncio.gather(attempt(), attempt(), return_exceptions=True)
        assert sum(isinstance(item, VersionConflictError) for item in results) == 1
        baseline = await effects(harness)
        with pytest.raises(VersionConflictError):
            await attempt()
        assert await effects(harness) == baseline
        assert (
            len(
                cast(
                    "list[object]",
                    (await service.record(actor, OBJECT, record.id))["history"],
                )
            )
            == ENTRY_FACTS
        )

    run_identity_scenario(scenario)


def test_effect_targets_and_assignment_require_current_actor_acl() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, member, service, config = await configured(harness)
        role = await (await harness.container.get(AccessCatalogue)).create(
            actor, "Role", {"name": "Effects"}
        )
        case = Case(actor, member, role.id, uuid4(), {}, {}, "")
        writer = await harness.container.get(RecordWriter)
        record = await writer.create(
            OBJECT, {"name": "ACL", "amount": 1}, actor_id=actor
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        target = next(item for item in config.default.stages if item.role == "normal")
        await permission_rules(
            harness,
            case,
            Permission("User", "read", "all"),
            Permission(OBJECT, "read", "all"),
            Permission(OBJECT, "update", "all"),
            Permission(OBJECT, "update", "denied", "amount"),
            Permission(OBJECT, "assign", "all"),
            Permission(OBJECT, "relate", "all"),
        )
        await assign_test_role(harness, case)
        baseline = await effects(harness)
        with pytest.raises(AccessDeniedError):
            await commands.update(
                member,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version,
                    await revision(harness, member),
                    {"status": target.key},
                ),
            )
        assert await effects(harness) == baseline
        await permission_rules(
            harness,
            case,
            Permission("User", "read", "all"),
            Permission(OBJECT, "read", "all"),
            Permission(OBJECT, "update", "all"),
        )
        with pytest.raises(AccessDeniedError):
            await commands.update(
                member,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version,
                    await revision(harness, member),
                    {"status": target.key},
                ),
            )
        await permission_rules(
            harness,
            case,
            Permission("User", "read", "all"),
            Permission(OBJECT, "read", "all"),
            Permission(OBJECT, "update", "all"),
            Permission(OBJECT, "assign", "all"),
            Permission(OBJECT, "relate", "all"),
        )
        changed = await commands.update(
            member,
            OBJECT,
            record.id,
            RecordPatch(
                record.version, await revision(harness, member), {"status": target.key}
            ),
        )
        assert changed.version == record.version + 1
        assert await relation_value(harness, actor, record.id, "assignedBy") == str(
            member
        )
        assert (
            len(
                cast(
                    "list[object]",
                    (await service.record(actor, OBJECT, record.id))["history"],
                )
            )
            == ENTRY_FACTS
        )

    run_identity_scenario(scenario)


def test_effect_policy_change_fences_stale_model_and_preserves_actual_stage() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, config = await configured(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        record = await commands.create(
            actor,
            OBJECT,
            RecordCreate(
                await revision(harness, actor), {"name": "Policy", "amount": 1}
            ),
        )
        model = config.default
        target = next(item for item in model.stages if item.role == "normal")
        raw = config.model_dump(mode="json", by_alias=True)
        first = cast("list[dict[str, object]]", raw["pipelines"])[0]
        for edge in cast("list[dict[str, object]]", first["transitions"]):
            if edge["toStageId"] == str(target.id):
                edge["effects"] = [
                    {"field": "amount", "kind": "set", "value": 16},
                    {"field": "reason", "kind": "set", "value": "Changed"},
                ]
        await service.put(actor, OBJECT, PipelineConfiguration.model_validate(raw), 2)
        fresh = await revision(harness, actor)
        assert fresh != record.model_revision
        baseline = await effects(harness)
        with pytest.raises(VersionConflictError):
            await commands.update(
                actor,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version, record.model_revision, {"status": target.key}
                ),
            )
        assert await effects(harness) == baseline
        current = await (await harness.container.get(RecordReader)).get(
            OBJECT, record.id
        )
        assert current.values["status"] == model.start.key
        changed = await commands.update(
            actor,
            OBJECT,
            record.id,
            RecordPatch(record.version, fresh, {"status": target.key}),
        )
        assert changed.values["amount"] == CHANGED_AMOUNT

    run_identity_scenario(scenario)
