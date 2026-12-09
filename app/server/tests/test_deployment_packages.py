"""Validate persisted and executable transition material."""

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from mp_crm.bootstrap.deployment_packages import Catalog, PackageStore, plan_route
from mp_crm.core.identity.errors import IdentitySchemaError

FLOOR = "0.1.0-alpha.3"
MIDDLE = "0.1.0-alpha.4"
NEWEST = "0.1.0-alpha.5"
FACTORY = "a" * 64


def edge(source: str, target: str) -> dict[str, object]:
    signature = {"factory": FACTORY, "service": {"record_identity": "a" * 64}}
    return {
        "from": source,
        "to": target,
        "before": signature,
        "after": signature,
        "forward": {"checks": ["SELECT true"], "statements": []},
        "reverse": {"checks": ["SELECT true"], "statements": []},
    }


def catalog(*edges: dict[str, object]) -> Catalog:
    return Catalog.model_validate_json(
        json.dumps({"format": 1, "rollback_floor": FLOOR, "transitions": edges})
    )


def test_skip_and_rollback_use_the_same_packages_without_registered_versions(
    tmp_path: Path,
) -> None:
    packages = catalog(edge(FLOOR, MIDDLE), edge(MIDDLE, NEWEST)).transitions
    store = PackageStore(tmp_path)
    store.persist(packages)
    restored = tuple(store.read(package.checksum) for package in packages)
    assert plan_route(FLOOR, NEWEST, restored, floor=FLOOR) == packages
    assert plan_route(NEWEST, MIDDLE, restored, floor=FLOOR) == packages[1:]


def test_corrupt_packages_and_unsupported_rollback_fail_closed(tmp_path: Path) -> None:
    non_reversible = edge(MIDDLE, NEWEST) | {"reverse": None}
    packages = catalog(edge(FLOOR, MIDDLE), non_reversible).transitions
    store = PackageStore(tmp_path)
    with pytest.raises(IdentitySchemaError, match="rollback"):
        plan_route(NEWEST, FLOOR, packages, floor=FLOOR)
    with pytest.raises(IdentitySchemaError, match=r"minimum.*alpha\.4"):
        plan_route(NEWEST, FLOOR, packages, floor=MIDDLE)
    with pytest.raises(IdentitySchemaError, match="missing"):
        store.read(packages[0].checksum)
    store.persist(packages)
    (tmp_path / "packages" / (packages[0].checksum + ".json")).write_text("{}")
    with pytest.raises(IdentitySchemaError, match="checksum"):
        store.read(packages[0].checksum)


def test_rejects_transaction_control_and_ambiguous_routes() -> None:
    invalid = edge(FLOOR, MIDDLE) | {
        "forward": {"checks": [], "statements": ["COMMIT"]}
    }
    with pytest.raises(ValidationError, match="Unsupported SQL"):
        catalog(invalid)
    with pytest.raises(ValidationError, match="linear"):
        catalog(edge(FLOOR, MIDDLE), edge(FLOOR, NEWEST))
