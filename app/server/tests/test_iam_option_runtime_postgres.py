"""Protected account commands use the same option policy without a DI cycle."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.bootstrap.record_command_ports import UserRecordCommands
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.options.errors import OptionUnavailableError
from mp_crm.options.models import Catalog, CatalogItem
from mp_crm.records.definitions import parse_definition
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_option_catalog_runtime_postgres import exported, publish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def catalog() -> Catalog:
    return Catalog(
        id=uuid4(),
        key="account_badges",
        label="Badges",
        items=tuple(
            CatalogItem(id=uuid4(), key=key, label=key.upper(), order=index)
            for index, key in enumerate(("a", "b"))
        ),
    )


def badge(source: Catalog, *, conditional: bool) -> dict[str, object]:
    config: dict[str, object] = {
        "optionSource": {"kind": "catalog", "catalogId": str(source.id)}
    }
    if conditional:
        config["optionRules"] = [
            {
                "conditions": [
                    {"field": "displayName", "op": "eq", "value": "Allowed"}
                ],
                "optionKeys": ["a"],
            },
            {"conditions": [], "optionKeys": ["b"]},
        ]
    return {"type": "enum", "defaultValue": "a", "config": config}


def test_protected_iam_valid_and_invalid_conditional_defaults_and_updates() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        source = catalog()
        payload = (await exported(harness)).payload()
        payload["catalogs"] = [source.model_dump(mode="json", by_alias=True)]
        user = next(
            item
            for item in cast("list[dict[str, object]]", payload["entities"])
            if item["key"] == "User"
        )
        cast("dict[str, object]", user["fields"])["badge"] = badge(
            source, conditional=True
        )
        await publish(harness, actor.id, payload)
        accounts = await harness.container.get(UserAdministration)
        created = await accounts.create(
            actor.id,
            email="allowed@example.com",
            display_name="Allowed",
            password=password_value(),
        )
        assert created.values["badge"] == "a"
        baseline = await harness.counts()
        with pytest.raises(OptionUnavailableError):
            await accounts.create(
                actor.id,
                email="blocked@example.com",
                display_name="Blocked",
                password=password_value(),
            )
        assert await harness.counts() == baseline
        protected = (await harness.container.get(UserRecordCommands)).writer
        changed = await protected.update(
            "User",
            created.id,
            created.version,
            {"displayName": "Blocked", "badge": "b"},
            actor_id=actor.id,
        )
        assert changed.values["badge"] == "b"
        with pytest.raises(OptionUnavailableError):
            await protected.update(
                "User",
                created.id,
                changed.version,
                {"displayName": "Must rollback", "badge": "a"},
                actor_id=actor.id,
            )
        current = await (await harness.container.get(RecordReader)).get(
            "User", created.id
        )
        assert current.version == changed.version
        assert current.values["displayName"] == "Blocked"
        assert current.values["badge"] == "b"
        verified = await (await harness.container.get(CredentialVerifier)).verify(
            "allowed@example.com", password_value()
        )
        assert verified is not None
        assert verified.id == created.id

    run_identity_scenario(scenario)


def test_initial_administrator_accepts_actor_independent_catalog_defaults() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = catalog()
        applier = await harness.container.get(SchemaApplier)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            current = await registry.get(connection, "User")
            raw = cast("dict[str, object]", json.loads(current.snapshot))
            fields = cast("dict[str, object]", raw["fields"])
            fields["badge"] = badge(source, conditional=False)
            fields["badges"] = {
                "type": "multi_enum",
                "defaultValue": ["a"],
                "config": {
                    "optionSource": {"kind": "catalog", "catalogId": str(source.id)}
                },
            }
            await applier.apply_definitions(
                connection,
                [parse_definition(raw, option_catalogs=(source,))],
                publication=PublicationOptions(option_catalogs=(source,)),
            )
        actor = await harness.bootstrap()
        assert actor.values["badge"] == "a"
        assert actor.values["badges"] == ("a",)
        verified = await (await harness.container.get(CredentialVerifier)).verify(
            "admin@example.com", password_value()
        )
        assert verified is not None
        assert verified.id == actor.id

    run_identity_scenario(scenario)
