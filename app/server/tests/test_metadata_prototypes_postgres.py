"""Current Python P2/P8: 10k evolution and portable behavior in two databases."""

from __future__ import annotations

import json
import os
from contextlib import contextmanager
from copy import deepcopy
from importlib.metadata import version
from time import perf_counter
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import UUID, uuid4

import psycopg
import pytest
from psycopg import sql
from sqlalchemy import func, select, text
from sqlalchemy.engine import make_url

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.product_version import product_version, version_parts
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.calculations.deferred import pending_calculations
from mp_crm.orm.deployment import DeploymentSchema, storage_contract
from mp_crm.orm.deployment_state import CONTRACTS, STATE
from mp_crm.orm.factory_schema import factory_schema_table
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, RecordError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import record_table
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import current_policy_revision
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_query_scaling_postgres import definitions as query_definitions
from tests.test_record_query_scaling_postgres import seed
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from collections.abc import Callable, Generator

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ROWS = 10_000
SAMPLE = 42
WORKFLOW_QUANTITY = 7


def entities() -> list[dict[str, object]]:
    group, record = query_definitions()
    cast("dict[str, object]", group["fields"])["total"] = {
        "type": "rollup",
        "storage": "virtual",
        "config": {"calculation": {"path": "records.quantity", "aggregate": "sum"}},
    }
    cast("dict[str, object]", record["fields"]).update(
        {
            "doubled": {
                "type": "integer",
                "storage": "virtual",
                "formula": {"enabled": True, "expression": "quantity * 2"},
            },
            "state": {"type": "enum", "config": {"options": ["open", "done"]}},
            "trackedOnly": {"type": "integer"},
        }
    )
    return [group, record]


def entity(bundle: dict[str, object], key: str = "QueryRecord") -> dict[str, object]:
    return next(
        item
        for item in cast("list[dict[str, object]]", bundle["entities"])
        if item["key"] == key
    )


def fields(document: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", document["fields"])


async def publish_definitions(
    harness: IdentityHarness, actor: UUID, documents: list[dict[str, object]]
) -> None:
    """Publish entity changes alongside authored resources in the same checkpoint."""
    service = await harness.container.get(ConfigurationAdministration)
    bundle = cast("dict[str, object]", (await service.export(actor))["bundle"])
    replacements = {item["key"]: item for item in documents}
    installed = cast("list[dict[str, object]]", bundle["entities"])
    bundle["entities"] = [
        item for item in installed if item["key"] not in replacements
    ] + documents
    await publish(service, actor, bundle)


async def publish(
    service: ConfigurationAdministration, actor: UUID, payload: object
) -> dict[str, object]:
    plan = await service.preview(actor, payload)
    with actor_context(actor):
        return await service.publish(
            actor,
            payload,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )


async def workflow(
    harness: IdentityHarness, actor: UUID, *, tracked: bool = False
) -> UUID:
    identifier = uuid4()
    service = await harness.container.get(WorkflowAdministration)
    trigger: dict[str, object] = {"kind": "action"}
    nodes: list[dict[str, object]] = [
        {"id": "start", "kind": "trigger", "label": "Start"}
    ]
    edges: list[dict[str, object]] = []
    if tracked:
        trigger = {
            "kind": "update",
            "object_key": "QueryRecord",
            "config": {"event": {"fields": ["trackedOnly"]}},
        }
        edges.append({"source": "start", "target": "end"})
    else:
        nodes.append(
            {
                "id": "create",
                "kind": "create",
                "label": "Create",
                "config": {
                    "objectKey": "QueryRecord",
                    "values": {
                        "name": {"$ref": "input.name"},
                        "quantity": WORKFLOW_QUANTITY,
                    },
                },
            }
        )
        edges.extend(
            [
                {"source": "start", "target": "create"},
                {"source": "create", "target": "end"},
            ]
        )
    nodes.append({"id": "end", "kind": "end", "label": "End"})
    definition: dict[str, object] = {
        "name": "Portable conformance",
        "trigger": trigger,
        "graph": {"nodes": nodes, "edges": edges},
    }
    await service.save(actor, identifier, 0, "Portable conformance", definition)
    await service.publish(actor, identifier, 1)
    return identifier


async def inventory(
    harness: IdentityHarness,
) -> dict[str, tuple[UUID, dict[str, UUID]]]:
    async with harness.database.engine.connect() as connection:
        definitions = await (await harness.container.get(Registry)).all(connection)
    return {
        item.key: (item.id, {field.key: field.id for field in item.fields})
        for item in definitions
    }


async def measurements(harness: IdentityHarness) -> dict[str, object]:
    async with harness.database.engine.connect() as connection:
        definition = await (await harness.container.get(Registry)).get(
            connection, "QueryRecord"
        )
        table = record_table(definition)
        result: dict[str, object] = {}
        for label, predicate in (
            ("sparse", table.c.quantity == SAMPLE),
            ("dense", table.c.quantity >= 0),
        ):
            statement = (
                select(table.c.record_id)
                .where(predicate)
                .compile(
                    dialect=connection.dialect, compile_kwargs={"literal_binds": True}
                )
            )
            plan = await connection.scalar(
                text("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + str(statement))
            )
            result[label] = plan
        return result


def test_ten_thousand_record_evolution_preserves_data_and_rejects_failures(  # noqa: PLR0915 - one P2 evolution and failure matrix.
    record_property: Callable[[str, object], None],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:  # noqa: PLR0915 - one P2 before/evolve/failure comparison.
        admin = await harness.bootstrap()
        with patch(
            "tests.test_record_query_scaling_postgres.definitions",
            return_value=entities(),
        ):
            definition, _ = await seed(harness, ROWS)
        service = await harness.container.get(ConfigurationAdministration)
        exported = await service.export(admin.id)
        original = cast("dict[str, object]", exported["bundle"])
        original["layouts"] = [
            {
                "formatVersion": 2,
                "entity": "QueryRecord",
                "kind": "list",
                "blocks": [
                    {
                        "key": "main",
                        "rows": [
                            {
                                "key": "row",
                                "columns": [
                                    {
                                        "key": "column",
                                        "fields": ["name", "quantity", "doubled"],
                                    }
                                ],
                            }
                        ],
                    }
                ],
            }
        ]
        await publish(service, admin.id, original)
        catalogue = await harness.container.get(AccessCatalogue)
        role = await catalogue.create(admin.id, "Role", {"name": "P2 quantity reader"})
        await (await harness.container.get(RolePolicies)).replace(
            admin.id,
            role.id,
            await current_policy_revision(harness),
            (Permission("QueryRecord", "read", "all", "quantity"),),
        )
        tracked = await workflow(harness, admin.id, tracked=True)
        assert tracked is not None
        identities = await inventory(harness)
        unindexed = await measurements(harness)
        async with harness.database.engine.begin() as connection:
            table = record_table(definition)
            await connection.execute(table.update().values(state="done"))
            before = (
                await connection.execute(
                    select(table.c.record_id, table.c.name, table.c.quantity).order_by(
                        table.c.record_id
                    )
                )
            ).all()
        candidate = cast(
            "dict[str, object]", (await service.export(admin.id))["bundle"]
        )
        current = entity(candidate)
        fields(current)["added"] = {"type": "integer", "defaultValue": 7}
        fields(current)["nullable"] = {"type": "short_text"}
        fields(current)["state"]["config"] = {"options": ["open", "done", "new"]}
        current["indexes"] = [{"key": "quantityIndex", "fields": ["quantity"]}]
        candidate["translations"] = {
            "en": {
                "common": {},
                "entities": {
                    "QueryRecord": {"fields": {"quantity": "Renamed quantity"}}
                },
            }
        }
        started = perf_counter()
        await publish(service, admin.id, candidate)
        elapsed = (perf_counter() - started) * 1000
        active = await service.export(admin.id)
        installed = await inventory(harness)
        for key, (object_id, field_ids) in identities.items():
            assert installed[key][0] == object_id
            assert {field: installed[key][1][field] for field in field_ids} == field_ids
        async with harness.database.engine.connect() as connection:
            table = record_table(
                await (await harness.container.get(Registry)).get(
                    connection, "QueryRecord"
                )
            )
            assert (
                await connection.execute(
                    select(table.c.record_id, table.c.name, table.c.quantity).order_by(
                        table.c.record_id
                    )
                )
            ).all() == before
            count = await connection.scalar(
                select(func.count())
                .select_from(table)
                .where(table.c.added == WORKFLOW_QUANTITY, table.c.nullable.is_(None))
            )
            assert count == ROWS  # Includes the archived fixture rows.
        normalized = deepcopy(cast("dict[str, object]", active["bundle"]))
        fields(entity(normalized))["quantity"]["type"] = "date"
        plan = await service.preview(admin.id, normalized)
        assert plan["sourceDigest"] == active["revision"]
        assert await service.export(admin.id) == active
        for mutation in ("enum", "dependency", "unique"):
            invalid = deepcopy(cast("dict[str, object]", active["bundle"]))
            changed = entity(invalid)
            if mutation == "enum":
                fields(changed)["state"]["config"] = {"options": ["open"]}
            elif mutation == "dependency":
                fields(changed)["quantity"]["archived"] = True
            else:
                changed["indexes"] = [
                    {"key": "quantityIndex", "fields": ["quantity"], "unique": True}
                ]
            with pytest.raises(RecordError):
                await service.preview(admin.id, invalid)
            assert await service.export(admin.id) == active
        indexed = await measurements(harness)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count()).select_from(pending_calculations)
                )
                == 0
            )
        record_property("rows", ROWS)
        record_property("publication_wall_ms", elapsed)
        record_property("unindexed", unindexed)
        record_property("indexed", indexed)
        print(  # noqa: T201 - isolated native workload evidence.
            json.dumps(
                {
                    "fixture": "P2-10000",
                    "rows": ROWS,
                    "publicationWallMs": elapsed,
                    "unindexed": unindexed,
                    "indexed": indexed,
                }
            ),
            flush=True,
        )

    run_identity_scenario(scenario, timeout=180)


def test_factory_type_upgrade_requires_migration_in_full_owner_path() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        await harness.bootstrap()
        registry = await harness.container.get(Registry)
        catalogue = await harness.container.get(SystemCatalogue)
        definitions = list(catalogue.definitions())
        for offset, definition in enumerate(definitions):
            if definition.key == "User":
                source = json.loads(definition.snapshot)
                source["fields"]["username"]["type"] = "long_text"
                definitions[offset] = parse_definition(source)
        owner = DeploymentSchema(
            harness.database.engine,
            IdentitySchema(
                harness.database.engine,
                SchemaApplier(
                    harness.database.engine, registry, SystemCatalogue(definitions)
                ),
                registry,
            ),
            registry,
        )
        async with harness.database.engine.connect() as connection:
            before = (
                await connection.run_sync(storage_contract),
                (await connection.execute(select(STATE))).all(),
                (await connection.execute(select(CONTRACTS))).all(),
                (await connection.execute(select(factory_schema_table))).all(),
            )
        installed = product_version(version("mp-crm-server"))
        major, minor, patch_level, _, _ = version_parts(installed)
        for target in (installed, f"{major}.{minor}.{patch_level + 1}"):
            with pytest.raises(DefinitionError, match="explicit migration"):
                await owner.plan(target)
            with pytest.raises(DefinitionError, match="explicit migration"):
                await owner.migrate(target)
            async with harness.database.engine.connect() as connection:
                after = (
                    await connection.run_sync(storage_contract),
                    (await connection.execute(select(STATE))).all(),
                    (await connection.execute(select(CONTRACTS))).all(),
                    (await connection.execute(select(factory_schema_table))).all(),
                )
            assert after == before

    run_identity_scenario(scenario, timeout=90)


def test_archiving_a_workflow_tracked_field_rejects_candidate() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, entities())
        await workflow(harness, admin.id, tracked=True)
        service = await harness.container.get(ConfigurationAdministration)
        before = await service.export(admin.id)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        fields(entity(candidate))["trackedOnly"]["archived"] = True
        with pytest.raises(RecordError):
            await service.preview(admin.id, candidate)
        assert await service.export(admin.id) == before

    run_identity_scenario(scenario)


@contextmanager
def clean_target_database(raw_url: str) -> Generator[str]:
    name = "metadata_p8_" + uuid4().hex
    url = make_url(raw_url)
    owner = psycopg.connect(
        url.set(drivername="postgresql").render_as_string(hide_password=False),
        autocommit=True,
    )
    try:
        owner.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
        try:
            yield url.set(database=name).render_as_string(hide_password=False)
        finally:
            assert name.startswith("metadata_p8_")
            assert owner.execute(
                "SELECT count(*) FROM pg_stat_activity WHERE datname=%s", (name,)
            ).fetchone() == (0,)
            owner.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(name)))
    finally:
        owner.close()


async def behavior(
    harness: IdentityHarness, actor: UUID, workflow_id: UUID
) -> dict[str, object]:
    writer = await harness.container.get(RecordWriter)
    reader = await harness.container.get(RecordReader)
    group = await writer.create("QueryGroup", {"name": "Equivalent group"})
    authorization = await harness.container.get(RecordAuthorization)
    uow = await harness.container.get(IUnitOfWork)

    async def revision() -> str:
        return (await authorization.resolve(actor, "QueryRecord")).model_revision

    row = await (await harness.container.get(AuthorizedRecordCommands)).create(
        actor,
        "QueryRecord",
        RecordCreate(
            await uow.execute(revision),
            {"name": "Equivalent fixture", "quantity": 3, "group": str(group.id)},
        ),
    )
    computed = await reader.get("QueryRecord", row.id)
    total = await reader.get("QueryGroup", group.id)
    executions = await harness.container.get(WorkflowExecutions)
    run = await executions.invoke(
        actor, workflow_id, "portable-test", {"name": "Workflow-only record"}
    )
    await finish(harness.container)
    assert (await executions.get(actor, run.id))["status"] == "succeeded"
    rows = await reader.list("QueryRecord", 20, 0)
    return {
        "doubled": computed.values["doubled"],
        "total": str(total.values["total"]),
        "quantity": sorted(cast("int", record.values["quantity"]) for record in rows),
        "records": await reader.count("QueryRecord"),
    }


def test_portable_bundle_has_same_hash_and_behavior_in_two_databases(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    portable: list[tuple[ConfigurationBundle, UUID]] = []
    identities: list[dict[str, tuple[UUID, dict[str, UUID]]]] = []
    outcomes: list[dict[str, object]] = []

    async def source(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, entities())
        service = await harness.container.get(ConfigurationAdministration)
        workflow_id = await workflow(harness, admin.id)
        bundle = ConfigurationBundle.parse((await service.export(admin.id))["bundle"])
        await publish(service, admin.id, bundle.payload())
        outcomes.append(await behavior(harness, admin.id, workflow_id))
        assert (
            ConfigurationBundle.parse((await service.export(admin.id))["bundle"])
            == bundle
        )
        portable.append((bundle, workflow_id))
        assert "Workflow-only record" not in bundle.source
        assert "admin@example.com" not in bundle.source
        assert "correct horse" not in bundle.source
        assert str(admin.id) not in bundle.source
        identities.append(await inventory(harness))

    async def destination(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        transferred, workflow_id = portable[0]
        assert "QueryRecord" not in await inventory(harness)
        result = await publish(service, admin.id, transferred.payload())
        assert result["revision"] == transferred.digest
        installed = await inventory(harness)
        assert installed["QueryRecord"][0] != identities[0]["QueryRecord"][0]
        assert installed["QueryRecord"][1] != identities[0]["QueryRecord"][1]
        assert (
            await (await harness.container.get(RecordReader)).count("QueryRecord") == 0
        )
        assert (await publish(service, admin.id, transferred.payload()))[
            "changed"
        ] is False
        assert await inventory(harness) == installed
        for invalid in (
            {**transferred.payload(), "formatVersion": 999},
            {
                **transferred.payload(),
                "entities": [
                    *cast("list[object]", transferred.payload()["entities"]),
                    entity(transferred.payload()),
                ],
            },
        ):
            with pytest.raises((ConfigurationInvalidError, DefinitionError)):
                await service.preview(admin.id, invalid)
            assert await inventory(harness) == installed
            assert (await service.export(admin.id))["revision"] == transferred.digest
        workflows = await harness.container.get(WorkflowAdministration)
        draft = await workflows.get(admin.id, workflow_id)
        assert draft["publishedVersionId"] is None
        await workflows.publish(admin.id, workflow_id, cast("int", draft["revision"]))
        outcomes.append(await behavior(harness, admin.id, workflow_id))
        assert outcomes[1] == outcomes[0]
        assert (await service.export(admin.id))["revision"] == transferred.digest
        print(  # noqa: T201 - conformance evidence.
            json.dumps(
                {
                    "fixture": "P8-two-databases",
                    "checksum": transferred.digest,
                    "behavior": outcomes[1],
                    "physicalIds": "different across databases, stable on repeat",
                }
            ),
            flush=True,
        )

    raw_url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if raw_url is None:
        pytest.skip("MP_CRM_TEST_DATABASE_URL must name disposable PostgreSQL")
    run_identity_scenario(source, timeout=120)
    with clean_target_database(raw_url) as target:
        monkeypatch.setenv("MP_CRM_TEST_DATABASE_URL", target)
        run_identity_scenario(destination, timeout=120)
