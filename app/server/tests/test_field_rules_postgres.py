"""Real transaction checks for conditional fields through the common writer."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.fields.catalogue import capabilities
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import LocalizedValidationError, ValueValidationError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    business_definition,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_field_rules import CASES, source
from tests.test_identity_postgres import run_identity_scenario
from tests.workspace_access_support import crm_policy

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_list_filters_match_shared_field_rule_cases() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        definition = parse_definition(source({}))
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [definition])
            registry = await harness.container.get(Registry)
            definition = await registry.get(connection, definition.key)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        for case in CASES:
            if case.get("valid") is False:
                continue
            name = str(case["name"])
            values = cast("dict[str, object]", case["values"])
            row = await writer.create(definition.key, {"name": name, **values})
            decision = RecordDecision(definition, crm_policy(1, ()), administrator=True)
            if case.get("fieldRulesOnly"):
                with pytest.raises(ValueValidationError):
                    decision.query_plan(case["filters"])
                continue
            plan = decision.query_plan(case["filters"])
            matches = await reader.matching(plan, (row.id,))
            assert matches == ((row.id,) if case["match"] else ()), name

    run_identity_scenario(scenario)


def test_positive_currency_filter_and_conditional_readonly_agree() -> None:
    condition = [{"field": "price", "op": "gt", "value": "0"}]

    async def scenario(harness: IdentityHarness) -> None:
        definition = parse_definition(source({"editable": condition}))
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [definition])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        for amount in ("-0.01", "0", "0.00", "0.01"):
            row = await writer.create(definition.key, {"name": amount, "price": amount})
            if amount == "0.01":
                with pytest.raises(ValueValidationError, match="not editable"):
                    await writer.update(
                        definition.key, row.id, row.version, {"probe": "changed"}
                    )
            else:
                saved = await writer.update(
                    definition.key, row.id, row.version, {"probe": "changed"}
                )
                assert saved.values["probe"] == "changed"
        matches = await reader.list(definition.key, 10, 0, filters=condition)
        assert [match.values["name"] for match in matches] == ["0.01"]

    run_identity_scenario(scenario)


def test_scalar_filter_operator_matrix_on_postgres() -> None:
    samples: dict[str, tuple[object, object]] = {
        "text": ("alpha", "beta"),
        "memo": ("alpha", "beta"),
        "website": ("https://a.example/", "https://b.example/"),
        "stage": ("alpha", "beta"),
        "count": (0, 1),
        "amount": ("-0.00", "0.00001"),
        "price": ("0.00", "0.01"),
        "duration": (0, 1),
        "flag": (False, True),
        "day": ("2026-11-26", "2026-11-27"),
        "time": ("2026-11-27T00:00:00Z", "2026-11-27T00:00:00.000001Z"),
    }

    async def scenario(harness: IdentityHarness) -> None:
        document = source({})
        fields = cast("dict[str, object]", document["fields"])
        fields["duration"] = {"type": "duration"}
        fields["stage"] = {
            "type": "enum",
            "config": {
                "options": [{"key": key, "label": key} for key in ("alpha", "beta")]
            },
        }
        definition = parse_definition(document)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [definition])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        for index, name in enumerate(("low", "high")):
            values = {key: sample[index] for key, sample in samples.items()}
            await writer.create(definition.key, {"name": name, **values})
        for key, (_, high) in samples.items():
            operators = capabilities(definition.field(key).type)["filterOperators"]
            for op in cast("list[str]", operators):
                condition: dict[str, object] = {"field": key, "op": op}
                if op not in {"is_null", "is_not_null"}:
                    condition["value"] = [high] if op in {"in", "not_in"} else high
                found = await reader.list(definition.key, 10, 0, filters=[condition])
                expected = {
                    "low": op
                    in {
                        "ne",
                        "lt",
                        "lte",
                        "not_in",
                        "not_contains",
                        "not_starts_with",
                        "not_ends_with",
                        "is_not_null",
                    },
                    "high": op
                    in {
                        "eq",
                        "lte",
                        "gte",
                        "in",
                        "contains",
                        "starts_with",
                        "ends_with",
                        "is_not_null",
                    },
                }
                assert {str(row.values["name"]) for row in found} == {
                    name for name, matched in expected.items() if matched
                }, (key, op)

    run_identity_scenario(scenario)


def test_conditional_validation_is_atomic_and_noops_keep_the_version() -> None:
    condition = [{"field": "flag", "op": "eq", "value": True}]
    document: dict[str, object] = {
        "formatVersion": 2,
        "key": "ConditionalRecord",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "flag": {"type": "boolean", "defaultValue": False},
            "detail": {
                "type": "short_text",
                "editability": "read_only",
                "rules": {"required": condition, "editable": condition},
            },
        },
    }

    async def scenario(harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document)])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        with pytest.raises(ValueValidationError, match="Required field"):
            await writer.create("ConditionalRecord", {"name": "Invalid", "flag": True})
        assert await reader.list("ConditionalRecord", 10, 0) == []
        row = await writer.create("ConditionalRecord", {"name": "Created"})
        with pytest.raises(ValueValidationError, match="Required field"):
            await writer.update(
                "ConditionalRecord", row.id, row.version, {"flag": True}
            )
        unchanged = await reader.get("ConditionalRecord", row.id)
        assert unchanged.version == row.version
        assert unchanged.values["flag"] is False
        with pytest.raises(ValueValidationError, match="not editable"):
            await writer.update(
                "ConditionalRecord", row.id, row.version, {"detail": "Blocked"}
            )
        saved = await writer.update(
            "ConditionalRecord", row.id, row.version, {"flag": True, "detail": "Filled"}
        )
        assert saved.version == row.version + 1
        noop = await writer.update(
            "ConditionalRecord", row.id, saved.version, {"detail": "Filled"}
        )
        assert noop.version == saved.version
        locked = await writer.update(
            "ConditionalRecord", row.id, saved.version, {"flag": False}
        )
        assert locked.values["detail"] == "Filled"

    run_identity_scenario(scenario)


def test_http_rules_use_the_canonical_mutation_and_acl_safe_metadata() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        document = business_definition()
        condition = [
            {
                "field": "secret",
                "left": {"$expr": 'concat(currentRecord.values.name, "!")'},
                "op": "eq",
                "value": "Hidden literal!",
            }
        ]
        rules = {"required": condition, "visible": condition, "editable": condition}
        cast("dict[str, dict[str, object]]", document["fields"])["secret"]["rules"] = (
            rules
        )
        cast("dict[str, dict[str, object]]", document["fields"])["secret"][
            "editability"
        ] = "read_only"
        cast("dict[str, dict[str, object]]", document["fields"])["secret"]["hidden"] = (
            True
        )
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document)])
        metadata = await client.get(
            f"/api/metadata/objects/{BUSINESS}", headers=case.admin_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        descriptor = next(
            field for field in metadata.json()["fields"] if field["key"] == "secret"
        )
        assert descriptor["rules"] == rules
        assert descriptor["hidden"] is True
        assert descriptor["uiEditable"] is True
        assert descriptor["editability"] == "read_only"
        model = metadata.json()["modelRevision"]
        missing = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={"modelRevision": model, "values": {"name": "Hidden literal"}},
        )
        assert missing.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, missing.text
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "values": {"name": "Hidden literal", "secret": "Filled"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        path = f"/api/records/{BUSINESS}/{created.json()['id']}"
        denied = await client.patch(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "expectedVersion": created.json()["version"],
                "values": {"name": "Locked", "secret": "Changed"},
            },
        )
        assert denied.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, denied.text
        saved = await client.get(path, headers=case.admin_headers)
        assert saved.json()["version"] == created.json()["version"]
        assert saved.json()["values"]["name"] == "Hidden literal"
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "*", "all"),
            Permission(BUSINESS, "read", "denied", "name"),
        )
        await assign_test_role(harness, case)
        projected = await client.get(
            f"/api/metadata/objects/{BUSINESS}", headers=case.member_headers
        )
        assert projected.status_code == HTTPStatus.OK, projected.text
        descriptor = next(
            field for field in projected.json()["fields"] if field["key"] == "secret"
        )
        assert "rules" not in descriptor
        assert descriptor["uiEditable"] is False
        assert set(descriptor["rulesUnavailable"]) == {
            "required",
            "visible",
            "editable",
        }
        assert "Hidden literal" not in projected.text

    run_http_scenario(scenario)


def test_required_exception_and_editable_lock_use_final_values() -> None:
    condition = [{"field": "flag", "op": "eq", "value": True}]
    document: dict[str, object] = {
        "formatVersion": 2,
        "key": "RuleExceptions",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "flag": {"type": "boolean", "defaultValue": False},
            "detail": {
                "type": "short_text",
                "required": True,
                "rules": {"required": condition, "editable": condition},
            },
        },
    }

    async def scenario(harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document)])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        with pytest.raises(ValueValidationError, match="Required field"):
            await writer.create("RuleExceptions", {"name": "Missing"})
        optional = await writer.create(
            "RuleExceptions", {"name": "Optional", "flag": True}
        )
        assert optional.values["detail"] is None
        with pytest.raises(ValueValidationError, match="Required field"):
            await writer.update(
                "RuleExceptions", optional.id, optional.version, {"flag": False}
            )
        saved = await writer.update(
            "RuleExceptions",
            optional.id,
            optional.version,
            {"flag": False, "detail": "Filled"},
        )
        with pytest.raises(ValueValidationError, match="not editable"):
            await writer.update(
                "RuleExceptions",
                saved.id,
                saved.version,
                {"flag": True, "detail": None},
            )
        unchanged = await reader.get("RuleExceptions", saved.id)
        assert unchanged.values["detail"] == "Filled"
        assert unchanged.version == saved.version

    run_identity_scenario(scenario)


def test_http_required_exception_has_nullable_schemas_and_atomic_patch() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        document = business_definition()
        fields = cast("dict[str, dict[str, object]]", document["fields"])
        fields["secret"].update(
            required=True,
            hidden=True,
            rules={
                "required": [{"field": "name", "op": "eq", "value": "Optional"}],
            },
        )
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document)])
        metadata = await client.get(
            f"/api/metadata/objects/{BUSINESS}", headers=case.admin_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        payload = metadata.json()
        model = payload["modelRevision"]
        for mode in ("create", "patch"):
            schema = payload["valuesSchemas"][mode]
            assert "secret" not in schema["required"]
            assert {"type": "null"} in schema["properties"]["secret"]["anyOf"]
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "values": {"name": "Optional", "secret": None},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        path = f"/api/records/{BUSINESS}/{created.json()['id']}"
        version = created.json()["version"]
        denied = await client.patch(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "expectedVersion": version,
                "values": {"name": "Required"},
            },
        )
        assert denied.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, denied.text
        unchanged = await client.get(path, headers=case.admin_headers)
        assert unchanged.json()["version"] == version
        assert unchanged.json()["values"]["name"] == "Optional"
        saved = await client.patch(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "expectedVersion": version,
                "values": {"name": "Required", "secret": "Filled"},
            },
        )
        assert saved.status_code == HTTPStatus.OK, saved.text
        cleared = await client.patch(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "expectedVersion": saved.json()["version"],
                "values": {"name": "Optional", "secret": None},
            },
        )
        assert cleared.status_code == HTTPStatus.OK, cleared.text
        assert cleared.json()["values"]["secret"] is None

    run_http_scenario(scenario)


def test_invalid_when_rejects_matches_and_calculation_errors_atomically() -> None:
    document: dict[str, object] = {
        "formatVersion": 2,
        "key": "RuleLimits",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "divisor": {"type": "integer"},
            "amount": {
                "type": "integer",
                "rules": {
                    "validation": {
                        "invalidWhen": [
                            {
                                "field": "amount",
                                "op": "gt",
                                "value": {"$expr": "9 / currentRecord.values.divisor"},
                            }
                        ],
                        "message": "Amount exceeds the limit",
                    }
                },
            },
            "tagList": {
                "type": "multi_enum",
                "config": {"options": ["allowed", "blocked"]},
                "rules": {
                    "validation": {
                        "invalidWhen": [
                            {"field": "tagList", "op": "eq", "value": ["blocked"]}
                        ],
                        "message": "Choose another tag",
                    }
                },
            },
        },
    }

    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document)])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        # NULL amount makes the comparison unknown; the optional field is allowed.
        row = await writer.create(
            "RuleLimits", {"name": "Line", "divisor": 2}, actor_id=admin.id
        )
        saved = await writer.update(
            "RuleLimits", row.id, row.version, {"amount": 4}, actor_id=admin.id
        )
        failures: list[tuple[dict[str, object], str, str]] = [
            ({"amount": 5}, "amount", "Amount exceeds the limit"),
            ({"divisor": 0}, "amount", "Division by zero"),
            ({"divisor": None}, "amount", "Division by zero"),
            ({"tagList": ["blocked"]}, "tagList", "Choose another tag"),
        ]
        for patch, field, reason in failures:
            with pytest.raises(LocalizedValidationError) as rejected:
                await writer.update(
                    "RuleLimits", row.id, saved.version, patch, actor_id=admin.id
                )
            assert rejected.value.field == field
            assert str(rejected.value) == reason
            current = await reader.get("RuleLimits", row.id)
            assert current.version == saved.version
            assert current.values["amount"] == saved.values["amount"]
        allowed = await writer.update(
            "RuleLimits",
            row.id,
            saved.version,
            {"amount": None, "tagList": ["allowed"]},
            actor_id=admin.id,
        )
        assert allowed.values["amount"] is None

    run_identity_scenario(scenario)
