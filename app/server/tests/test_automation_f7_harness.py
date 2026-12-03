"""Fail-closed artifact/resource gates and exact CPU/RSS parsing; no Docker starts."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.records.definitions import parse_definition
from tests.automation_f7_runtime import (
    CAPS,
    Artifact,
    Counters,
    StandError,
    compose_spec,
    cpu_percent,
    parse_counters,
)
from tests.automation_f7_seed import documents, fixture_id

if TYPE_CHECKING:
    from pathlib import Path


def artifact(path: Path, image: str) -> Path:
    source = path / "manifest.json"
    source.write_text('{"scope":"synthetic unit fixture"}', encoding="utf-8")
    config = path / "artifact.json"
    config.write_text(
        json.dumps(
            {
                "imageId": image,
                "sourceRevision": "1" * 40,
                "phase": "rec",
                "sourceManifest": str(source),
                "sourceManifestSha256": hashlib.sha256(source.read_bytes()).hexdigest(),
                "installedFiles": {
                    "/opt/venv/lib/python3.13/site-packages/mp_crm/__init__.py": "2"
                    * 64
                },
            }
        ),
        encoding="utf-8",
    )
    return config


@pytest.mark.parametrize(
    "image", ["mp-crm:latest", "mp-crm:develop", "sha256:short", ""]
)
def test_mutable_or_missing_artifact_cannot_start(image: str, tmp_path: Path) -> None:
    with pytest.raises(StandError, match="immutable"):
        Artifact.read(artifact(tmp_path, image))


def test_modified_manifest_cannot_start(tmp_path: Path) -> None:
    config = artifact(tmp_path, "sha256:" + "0" * 64)
    (tmp_path / "manifest.json").write_text("{}", encoding="utf-8")
    with pytest.raises(StandError, match="manifest changed"):
        Artifact.read(config)


def test_private_compose_has_localhost_ports_caps_and_no_source_mount(
    tmp_path: Path,
) -> None:
    frozen = Artifact.read(artifact(tmp_path, "sha256:" + "0" * 64))
    spec = compose_spec(
        frozen,
        "f7-123456abcdef",
        33201,
        "sha256:" + "3" * 64,
        "sha256:" + "4" * 64,
        dict.fromkeys(("runtime", "owner", "publisher", "administrator"), "synthetic"),
    )
    services = cast("dict[str, dict[str, object]]", spec["services"])
    assert services["api"]["ports"] == ["127.0.0.1:33201:3201"]
    assert services["postgres"]["ports"] == ["127.0.0.1::5432"]
    assert services["worker"]["mem_limit"] == 2 * 1024**3
    assert services["worker"]["cpus"] == CAPS["worker"][0]
    assert services["worker"]["volumes"] == ["state:/state"]
    assert services["worker"]["entrypoint"] == ["mp-crm-worker"]
    assert services["api"]["entrypoint"] == ["mp-crm-server"]
    with pytest.raises(StandError, match="project identity"):
        compose_spec(
            frozen, "working-crm", 33201, "sha256:" + "3" * 64, "sha256:" + "4" * 64, {}
        )


def test_cpu_denominator_is_one_core_and_rss_is_pid1_bytes() -> None:
    raw = (
        "usage_usec 1000000\nuser_usec 900000\n1024\n2048\noom_kill 0\n"
        "Name:\tpython\nVmRSS:\t16 kB\nVmHWM:\t32 kB\n"
    )
    counters = parse_counters(raw)
    assert counters.rss_bytes == 16 * 1024
    assert counters.rss_peak_bytes == 32 * 1024
    later = Counters(7_000_000, 1024, 2048, 16 * 1024, 32 * 1024, 0)
    assert cpu_percent(counters, later, 600) == 1.0
    with pytest.raises(StandError, match="restarted"):
        cpu_percent(later, counters, 600)
    with pytest.raises(StandError, match="Missing"):
        parse_counters(raw.replace("VmRSS:\t16 kB\n", ""))


def test_phase_compose_has_distinct_cache_and_allowlisted_database(
    tmp_path: Path,
) -> None:
    frozen = Artifact.read(artifact(tmp_path, "sha256:" + "0" * 64))
    spec = compose_spec(
        frozen,
        "f7-123456abcdef",
        33201,
        "sha256:" + "3" * 64,
        "sha256:" + "4" * 64,
        dict.fromkeys(("runtime", "owner", "publisher", "administrator"), "synthetic"),
        profiling=True,
        database="f7_mixed",
    )
    services = cast("dict[str, dict[str, object]]", spec["services"])
    environment = cast("dict[str, str]", services["api"]["environment"])
    assert "/f7_mixed?" in environment["MP_CRM_DATABASE_URL"]
    assert environment["MP_CRM_CACHE_NAMESPACE"].endswith("-f7-mixed")
    assert environment["MP_CRM_REQUEST_PROFILING_ENABLED"] == "true"
    with pytest.raises(StandError, match="private database"):
        compose_spec(
            frozen,
            "f7-123456abcdef",
            33201,
            "sha256:" + "3" * 64,
            "sha256:" + "4" * 64,
            {},
            database="working_db",
        )


def test_seed_uuid_order_preserves_declared_ring_locality() -> None:
    assert fixture_id("parent", 0) < fixture_id("parent", 1)
    assert fixture_id("parent", 49_999) < fixture_id("child", 0)
    with pytest.raises(StandError):
        fixture_id("parent", 50_000)


def test_seed_metadata_uses_the_existing_calculation_owner() -> None:
    catalogue = CalculationCatalogue(
        tuple(parse_definition(item) for item in documents())
    )
    assert ("F7Parent", "total") in catalogue.nodes
