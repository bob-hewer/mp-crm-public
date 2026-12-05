"""Isolated installed-process F7 stand: immutable artifacts, bounded caps, raw evidence.

This is an opt-in measurement command, not an in-process application benchmark.
No Docker operation is performed at import. A coordinator-provided artifact is
required before setup or measurement; live source is never mounted.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import secrets
import socket
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from http import HTTPStatus
from importlib.metadata import version
from pathlib import Path
from typing import TYPE_CHECKING, cast

import httpx

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

IMAGE_ID = re.compile(r"sha256:[a-f0-9]{64}\Z")
PROJECT = re.compile(r"f7-[a-f0-9]{12}\Z")
SHA256 = re.compile(r"[a-f0-9]{64}\Z")
CAPS = {
    "api": (2, 2 * 1024**3),
    "worker": (2, 2 * 1024**3),
    "postgres": (4, 6 * 1024**3),
    "redis": (1, 512 * 1024**2),
}
MEMORY_COUNTERS = (
    "/sys/fs/cgroup/memory.current",
    "/sys/fs/cgroup/memory.peak",
)
METRIC_PATHS = (
    "/sys/fs/cgroup/cpu.stat",
    *MEMORY_COUNTERS,
    "/sys/fs/cgroup/memory.events",
    "/proc/1/status",
)
IDLE_SECONDS = 600
SAMPLE_SECONDS = 5
CPU_PERCENT_LIMIT = 1.0


class StandError(RuntimeError):
    pass


def require(condition: bool, message: str) -> None:  # noqa: FBT001 - explicit assertion that remains active with optimized Python.
    if not condition:
        raise StandError(message)


def object_value(value: object) -> dict[str, object]:
    require(isinstance(value, dict), "Expected a JSON object")
    return cast("dict[str, object]", value)


@dataclass(frozen=True)
class Artifact:
    image_id: str
    source_revision: str
    phase: str
    manifest: Path
    manifest_sha256: str
    installed_files: dict[str, str]

    @classmethod
    def read(cls, path: Path) -> Artifact:
        raw = object_value(json.loads(path.read_text(encoding="utf-8-sig")))
        image, revision, phase = (
            str(raw.get(key, "")) for key in ("imageId", "sourceRevision", "phase")
        )
        require(
            bool(IMAGE_ID.fullmatch(image)), "An immutable Docker IMAGE ID is required"
        )
        require(
            bool(re.fullmatch(r"[a-f0-9]{40}", revision)),
            "Full source revision required",
        )
        require(phase in {"rec", "final_f6"}, "Artifact phase must be rec or final_f6")
        manifest = Path(str(raw.get("sourceManifest", ""))).resolve(strict=True)
        expected = str(raw.get("sourceManifestSha256", ""))
        require(bool(SHA256.fullmatch(expected)), "Source manifest SHA-256 required")
        require(
            hashlib.sha256(manifest.read_bytes()).hexdigest() == expected,
            "Source manifest changed",
        )
        files = object_value(raw.get("installedFiles"))
        require(bool(files), "Expected installed module files/hashes are required")
        checked: dict[str, str] = {}
        for name, digest in files.items():
            require(
                name.startswith("/") and ".." not in Path(name).parts,
                "Installed file path must be absolute",
            )
            require(
                isinstance(digest, str) and bool(SHA256.fullmatch(digest)),
                "Invalid installed file hash",
            )
            checked[name] = str(digest)
        return cls(image, revision, phase, manifest, expected, checked)


@dataclass(frozen=True)
class Counters:
    cpu_usec: int
    memory_bytes: int
    memory_peak_bytes: int
    rss_bytes: int
    rss_peak_bytes: int
    oom_kills: int


def parse_counters(source: str) -> Counters:
    scalars: list[int] = []
    fields: dict[str, int] = {}
    for line in source.splitlines():
        parts = line.split()
        if len(parts) == 1 and parts[0].isdigit():
            scalars.append(int(parts[0]))
        elif parts:
            key, *values = parts
            if key in {"usage_usec", "oom_kill", "VmRSS:", "VmHWM:"}:
                require(bool(values), "Missing metric value")
                value = values[0]
                require(value.isdigit(), "Invalid cgroup/process metric")
                fields[key] = int(value) * (1024 if key.startswith("Vm") else 1)
    require(
        len(scalars) == len(MEMORY_COUNTERS), "Expected memory.current and memory.peak"
    )
    require(
        set(fields) == {"usage_usec", "oom_kill", "VmRSS:", "VmHWM:"},
        "Missing required cgroup-v2/PID1 metric",
    )
    return Counters(
        fields["usage_usec"],
        scalars[0],
        scalars[1],
        fields["VmRSS:"],
        fields["VmHWM:"],
        fields["oom_kill"],
    )


def cpu_percent(before: Counters, after: Counters, seconds: float) -> float:
    require(
        seconds > 0 and after.cpu_usec >= before.cpu_usec,
        "Invalid CPU measurement interval/restarted container",
    )
    return (after.cpu_usec - before.cpu_usec) / 1_000_000 / seconds * 100


def run(
    command: Sequence[str], *, timeout: float = 60, input_text: str | None = None
) -> str:
    result = subprocess.run(  # noqa: S603 - generated argument vectors, never a shell command.
        list(command),
        capture_output=True,
        text=True,
        input=input_text,
        check=False,
        timeout=timeout,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    if result.returncode:
        # Do not echo a command's environment/expanded Compose credentials.
        message = (
            f"Tool failed ({result.returncode}): {command[0]} {result.stderr[-4000:]}"
        )
        raise StandError(message)
    return result.stdout.strip()


def free_port() -> int:
    with socket.socket() as connection:
        connection.bind(("127.0.0.1", 0))
        return int(connection.getsockname()[1])


def compose_spec(  # noqa: PLR0913 - explicit artifact, isolated infrastructure and synthetic credentials.
    artifact: Artifact,
    project: str,
    api_port: int,
    postgres_image: str,
    redis_image: str,
    passwords: Mapping[str, str],
    *,
    profiling: bool = False,
    database: str = "f7",
) -> dict[str, object]:
    require(bool(PROJECT.fullmatch(project)), "Invalid private project identity")
    require(database in {"f7", "f7_baseline", "f7_mixed"}, "Invalid private database")
    require(
        bool(IMAGE_ID.fullmatch(postgres_image))
        and bool(IMAGE_ID.fullmatch(redis_image)),
        "Infrastructure must also use resolved IMAGE IDs",
    )
    environment = {
        "MP_CRM_ENV": "test",
        "MP_CRM_BIND_HOST": "0.0.0.0",  # noqa: S104 - private container network; only localhost port is published.
        "MP_CRM_PORT": "3201",
        "MP_CRM_AUTH_WEB_ORIGIN": f"http://127.0.0.1:{api_port}",
        "MP_CRM_CACHE_REDIS_URL": "redis://redis:6379/0",
        "MP_CRM_CACHE_NAMESPACE": project + "-" + database.replace("_", "-"),
        "MP_CRM_FILE_STORAGE_ROOT": "/state/files",
        "MP_CRM_CONFIGURATION_SOURCE_ROOT": "/state/configuration",
        "MP_CRM_REQUEST_PROFILING_ENABLED": str(profiling).lower(),
        "MP_CRM_DATABASE_POOL_SIZE": "5",
        "MP_CRM_DATABASE_MAX_OVERFLOW": "2",
        "MP_CRM_PUBLISHER_URL": "http://publisher:3201",
    }

    def service(role: str, entrypoint: str) -> dict[str, object]:
        return {
            "image": artifact.image_id,
            "entrypoint": [entrypoint],
            "command": [],
            "cpus": 2,
            "mem_limit": 2 * 1024**3,
            "networks": ["measure"],
            "volumes": ["state:/state"],
            "restart": "no",
            "environment": {
                **environment,
                "MP_CRM_DATABASE_URL": f"postgresql+psycopg://f7_{role}:{passwords[role]}@postgres:5432/{database}?application_name=f7_{entrypoint}",
            },
        }

    services: dict[str, dict[str, object]] = {
        "api": service("runtime", "mp-crm-server"),
        "worker": service("runtime", "mp-crm-worker"),
        "publisher": service("publisher", "mp-crm-publisher"),
        "installer": service("owner", "mp-crm-install"),
        "roles": service("owner", "mp-crm-database-roles"),
        "postgres": {
            "image": postgres_image,
            "networks": ["measure"],
            "volumes": ["postgres:/var/lib/postgresql"],
            "ports": ["127.0.0.1::5432"],
            "command": [
                "postgres",
                "-c",
                "shared_preload_libraries=pg_stat_statements",
                "-c",
                "max_connections=40",
                "-c",
                "work_mem=16MB",
            ],
            "environment": {
                "POSTGRES_DB": "f7",
                "POSTGRES_USER": "f7_owner",
                "POSTGRES_PASSWORD": passwords["owner"],
            },
            "healthcheck": {
                "test": ["CMD", "pg_isready", "-U", "f7_owner", "-d", "f7"],
                "interval": "2s",
                "timeout": "2s",
                "retries": 30,
            },
        },
        "redis": {
            "image": redis_image,
            "networks": ["measure"],
            "command": ["redis-server", "--save", "", "--appendonly", "no"],
            "healthcheck": {
                "test": ["CMD", "redis-cli", "ping"],
                "interval": "2s",
                "timeout": "2s",
                "retries": 30,
            },
        },
    }
    services["api"]["ports"] = [f"127.0.0.1:{api_port}:3201"]
    cast("dict[str, str]", services["publisher"]["environment"])[
        "MP_CRM_PUBLISHER_URL"
    ] = ""
    cast("dict[str, str]", services["worker"]["environment"])[
        "MP_CRM_DATABASE_MAX_OVERFLOW"
    ] = "0"
    services["worker"]["command"] = ["--poll-seconds", "1"]
    cast("dict[str, str]", services["installer"]["environment"]).update(
        {
            "BOOTSTRAP_ADMIN_EMAIL": "f7-admin@example.test",
            "BOOTSTRAP_ADMIN_DISPLAY_NAME": "F7 synthetic administrator",
            "BOOTSTRAP_ADMIN_PASSWORD": passwords["administrator"],
        }
    )
    cast("dict[str, str]", services["roles"]["environment"]).update(
        {
            "MP_CRM_RUNTIME_DATABASE_USER": "f7_runtime",
            "MP_CRM_RUNTIME_DATABASE_PASSWORD": passwords["runtime"],
            "MP_CRM_PUBLISHER_DATABASE_USER": "f7_publisher",
            "MP_CRM_PUBLISHER_DATABASE_PASSWORD": passwords["publisher"],
        }
    )
    for name, (cpus, memory) in CAPS.items():
        services[name].update(cpus=cpus, mem_limit=memory)
    return {
        "name": project,
        "services": services,
        "volumes": {"state": {}, "postgres": {}},
        # A regular private bridge is required for loopback-published HTTP/PG
        # ports. This Docker engine does not publish ports on an internal bridge.
        "networks": {"measure": {}},
    }


class Runtime:
    def __init__(self, artifact: Artifact, root: Path) -> None:
        self.artifact = artifact
        self.project = "f7-" + secrets.token_hex(6)
        allowed = Path(__file__).resolve().parents[3] / ".runtime" / "f7"
        require(
            root.resolve().is_relative_to(allowed),
            "F7 output must stay in its private runtime directory",
        )
        self.root = root.resolve() / self.project
        self.root.mkdir(parents=True)
        self.compose = self.root / "compose.json"
        self.port = free_port()
        self.passwords = {
            name: secrets.token_hex(18)
            for name in ("owner", "runtime", "publisher", "administrator")
        }
        self.ids: dict[str, str] = {}
        self.database = "f7"

    def command(self, *arguments: str, timeout: float = 60) -> str:
        return run(
            [
                "docker",
                "compose",
                "--project-name",
                self.project,
                "-f",
                str(self.compose),
                *arguments,
            ],
            timeout=timeout,
        )

    def prepare(self) -> None:
        image = run(
            [
                "docker",
                "image",
                "inspect",
                self.artifact.image_id,
                "--format",
                "{{.Id}}",
            ]
        )
        require(
            image == self.artifact.image_id,
            "Resolved application image differs",
        )
        probe = (
            "import hashlib,json,shutil,sys,platform\n"
            "from pathlib import Path\n"
            "from importlib.metadata import version\n"
            "p=json.load(sys.stdin)\n"
            "entries=['mp-crm-server','mp-crm-worker','mp-crm-install',\n"
            "         'mp-crm-publisher','mp-crm-database-roles']\n"
            "print(json.dumps({'version':version('mp-crm-server'),\n"
            "'python':sys.version,'platform':platform.platform(),\n"
            "'files':{n:hashlib.sha256(Path(n).read_bytes()).hexdigest()\n"
            "         for n in p},\n"
            "'entrypoints':{n:shutil.which(n) for n in entries}}))"
        )
        probe_label = f"mp-crm.f7.probe={self.project}"
        try:
            observed = object_value(
                json.loads(
                    run(
                        [
                            "docker",
                            "run",
                            "-i",
                            "--rm",
                            "--label",
                            probe_label,
                            "--network",
                            "none",
                            "--entrypoint",
                            "python",
                            self.artifact.image_id,
                            "-c",
                            probe,
                        ],
                        input_text=json.dumps(self.artifact.installed_files),
                    )
                )
            )
        finally:
            remaining = run(["docker", "ps", "-aq", "--filter", "label=" + probe_label])
            if remaining:
                run(["docker", "rm", "-f", *remaining.splitlines()])
        require(
            observed.get("files") == self.artifact.installed_files,
            "Installed module bytes differ from frozen manifest",
        )
        require(
            all(object_value(observed["entrypoints"]).values()),
            "Required installed entry point absent",
        )
        (self.root / "artifact-probe.json").write_text(
            json.dumps(observed, indent=2), encoding="utf-8"
        )
        (self.root / "source-manifest.json").write_bytes(
            self.artifact.manifest.read_bytes()
        )
        helpers = (
            "automation_f7_runtime.py",
            "automation_f7_seed.py",
            "automation_f7_workload.py",
            "automation_f7_observation.py",
            "automation_f7_mixed.py",
            "test_automation_f7_harness.py",
            "test_automation_f7_workload.py",
        )
        (self.root / "harness-provenance.json").write_text(
            json.dumps(
                {
                    "host_python": sys.version,
                    "host_platform": platform.platform(),
                    "httpx_version": version("httpx"),
                    "psycopg_version": version("psycopg"),
                    "helper_sha256": {
                        name: hashlib.sha256(
                            Path(__file__).with_name(name).read_bytes()
                        ).hexdigest()
                        for name in helpers
                    },
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        hardware = object_value(
            json.loads(
                run(
                    [
                        "docker",
                        "info",
                        "--format",
                        (
                            '{"OSType":{{json .OSType}},'
                            '"Architecture":{{json .Architecture}},'
                            '"NCPU":{{.NCPU}},"MemTotal":{{.MemTotal}},'
                            '"KernelVersion":{{json .KernelVersion}},'
                            '"CgroupVersion":{{json .CgroupVersion}}}'
                        ),
                    ]
                )
            )
        )
        require(hardware.get("CgroupVersion") == "2", "This sampler requires cgroup v2")
        (self.root / "docker-hardware.json").write_text(
            json.dumps(
                {
                    key: hardware.get(key)
                    for key in (
                        "OSType",
                        "Architecture",
                        "NCPU",
                        "MemTotal",
                        "KernelVersion",
                        "CgroupVersion",
                    )
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        infrastructure = {
            name: run(["docker", "image", "inspect", reference, "--format", "{{.Id}}"])
            for name, reference in (
                ("postgres", "postgres:18.7-alpine"),
                ("redis", "redis:8.12.0-alpine"),
            )
        }
        self.compose.write_text(
            json.dumps(
                compose_spec(
                    self.artifact,
                    self.project,
                    self.port,
                    infrastructure["postgres"],
                    infrastructure["redis"],
                    self.passwords,
                ),
                indent=2,
            ),
            encoding="utf-8",
        )

    def start(self) -> None:
        self.command("up", "-d", "--wait", "postgres", "redis", timeout=90)
        self.command(
            "run",
            "--rm",
            "--entrypoint",
            "mkdir",
            "installer",
            "-p",
            "/state/files",
            "/state/configuration",
        )
        self.command("run", "--rm", "roles", "--prepare")
        install = self.command("run", "--rm", "installer", timeout=90)
        (self.root / "install.json").write_text(install, encoding="utf-8")
        self.command("run", "--rm", "roles", "--apply")
        self.command(
            "exec",
            "-T",
            "postgres",
            "psql",
            "-U",
            "f7_owner",
            "-d",
            "f7",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            "CREATE EXTENSION IF NOT EXISTS pg_stat_statements",
        )
        self.command("up", "-d", "api", "worker", "publisher")
        self.ids = {name: self.command("ps", "-q", name) for name in CAPS}
        for name, identity in self.ids.items():
            observed = object_value(json.loads(run(["docker", "inspect", identity]))[0])
            host = object_value(observed["HostConfig"])
            cpus, memory = CAPS[name]
            require(
                host.get("NanoCpus") == cpus * 1_000_000_000
                and host.get("Memory") == memory,
                "Container caps differ",
            )
        self.wait_ready()
        # No publisher process participates in the idle CPU observation.
        self.command("stop", "publisher")

    def wait_ready(self) -> None:
        with httpx.Client(trust_env=False, timeout=5) as client:
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                try:
                    if (
                        client.get(
                            f"http://127.0.0.1:{self.port}/api/health/ready"
                        ).status_code
                        == HTTPStatus.OK
                    ):
                        break
                except httpx.HTTPError:
                    pass
                time.sleep(0.5)
            else:
                message = "Isolated API readiness failed"
                raise StandError(message)

    def select_database(self, database: str) -> None:
        """Only private clones, after all existing application processes stop."""
        require(database in {"f7_baseline", "f7_mixed"}, "Invalid phase database")
        self.command("stop", "api", "worker", "publisher")
        raw = object_value(json.loads(self.compose.read_text(encoding="utf-8")))
        services = object_value(raw["services"])
        for name in ("api", "worker", "publisher", "installer", "roles"):
            environment = object_value(object_value(services[name])["environment"])
            previous = str(environment["MP_CRM_DATABASE_URL"])
            marker = f"/{self.database}?"
            require(marker in previous, "Unexpected private database URL")
            environment["MP_CRM_DATABASE_URL"] = previous.replace(
                marker, f"/{database}?", 1
            )
            environment["MP_CRM_CACHE_NAMESPACE"] = (
                self.project + "-" + database.replace("_", "-")
            )
            environment["MP_CRM_REQUEST_PROFILING_ENABLED"] = "true"
        self.database = database
        self.compose.write_text(json.dumps(raw, indent=2), encoding="utf-8")
        self.command("run", "--rm", "roles", "--apply")
        self.command("up", "-d", "--force-recreate", "api", "worker")
        self.ids.update(
            {name: self.command("ps", "-q", name) for name in ("api", "worker")}
        )
        self.wait_ready()

    def raw_database_url(self, database: str | None = None) -> str:
        selected = database or self.database
        require(
            selected in {"f7", "f7_baseline", "f7_mixed", "postgres"},
            "Invalid private database",
        )
        endpoint = self.command("port", "postgres", "5432")
        require(endpoint.startswith("127.0.0.1:"), "PostgreSQL is not localhost-only")
        port = int(endpoint.rsplit(":", 1)[1])
        return f"postgresql://f7_owner:{self.passwords['owner']}@127.0.0.1:{port}/{selected}"

    def counters(self, name: str) -> Counters:
        return parse_counters(
            run(["docker", "exec", self.ids[name], "cat", *METRIC_PATHS])
        )

    def capture(self) -> dict[str, tuple[float, Counters]]:
        result: dict[str, tuple[float, Counters]] = {}
        for name in CAPS:
            started = time.monotonic()
            counters = self.counters(name)
            result[name] = ((started + time.monotonic()) / 2, counters)
        return result

    def database_stats(self) -> dict[str, object]:
        statement = """
            SELECT json_build_object(
              'connections', coalesce((SELECT json_object_agg(application_name,n)
                FROM (SELECT application_name,count(*) n FROM pg_stat_activity
                  WHERE datname=current_database() GROUP BY application_name) c), '{}'),
              'runtime_sql_calls', coalesce((SELECT sum(calls) FROM pg_stat_statements
                WHERE userid=(SELECT oid FROM pg_roles WHERE rolname='f7_runtime')
                  AND dbid=(SELECT oid FROM pg_database
                    WHERE datname=current_database())),0),
              'tuple_inserts',(SELECT sum(n_tup_ins) FROM pg_stat_user_tables),
              'tuple_updates',(SELECT sum(n_tup_upd) FROM pg_stat_user_tables),
              'tuple_deletes',(SELECT sum(n_tup_del) FROM pg_stat_user_tables))
        """
        stats = object_value(
            json.loads(
                self.command(
                    "exec",
                    "-T",
                    "postgres",
                    "psql",
                    "-U",
                    "f7_owner",
                    "-d",
                    self.database,
                    "-Atc",
                    statement,
                )
            )
        )
        connections = object_value(stats["connections"])
        for application, cap in (("f7_mp-crm-server", 7), ("f7_mp-crm-worker", 5)):
            count = connections.get(application, 0)
            require(
                isinstance(count, int) and count <= cap,
                "Observed pool connection cap exceeded",
            )
        return stats

    def sample_idle(self, *, seconds: int = IDLE_SECONDS) -> dict[str, object]:
        require(
            seconds >= IDLE_SECONDS,
            "The idle hypothesis requires a full 600-second observation",
        )
        time.sleep(60)  # Warmup belongs outside the measured interval.
        first = self.capture()
        initial = {name: value for name, (_, value) in first.items()}
        rss_max = {name: value.rss_bytes for name, value in initial.items()}
        memory_max = {name: value.memory_bytes for name, value in initial.items()}
        initial_database = self.database_stats()
        started = time.monotonic()
        rows: list[dict[str, object]] = []
        while True:
            elapsed = time.monotonic() - started
            last = self.capture()
            current = {name: value for name, (_, value) in last.items()}
            for name, value in current.items():
                rss_max[name] = max(rss_max[name], value.rss_bytes)
                memory_max[name] = max(memory_max[name], value.memory_bytes)
            rows.append(
                {
                    "seconds": elapsed,
                    "database": self.database_stats(),
                    "containers": {
                        name: asdict(value) for name, value in current.items()
                    },
                }
            )
            (self.root / "idle-samples.json").write_text(
                json.dumps(rows, indent=2), encoding="utf-8"
            )
            if elapsed >= seconds:
                break
            time.sleep(min(SAMPLE_SECONDS, seconds - elapsed))
        duration = time.monotonic() - started
        counter_seconds = {name: last[name][0] - first[name][0] for name in CAPS}
        cpu = {
            name: cpu_percent(initial[name], current[name], counter_seconds[name])
            for name in CAPS
        }
        require(
            all(value.oom_kills == 0 for value in current.values()),
            "OOM occurred",
        )
        return {
            "kind": "REC idle baseline"
            if self.artifact.phase == "rec"
            else "final F6 idle",
            "seconds": duration,
            "counter_seconds": counter_seconds,
            "initial_database": initial_database,
            "final_database": rows[-1]["database"],
            "cpu_percent_one_core": cpu,
            "worker_idle_budget_percent": CPU_PERCENT_LIMIT,
            "worker_idle_passed": cpu["worker"] <= CPU_PERCENT_LIMIT,
            "idle_pid1_rss_max_bytes": rss_max,
            "idle_cgroup_memory_max_bytes": memory_max,
            "lifetime_pid1_rss_peak_bytes": {
                name: value.rss_peak_bytes for name, value in current.items()
            },
            "lifetime_cgroup_memory_peak_bytes": {
                name: value.memory_peak_bytes for name, value in current.items()
            },
            "sampler": (
                "5-second cat of cgroup-v2 and PID1 counters; "
                "its small in-container CPU cost is included"
            ),
        }

    def cleanup(self) -> None:
        if not self.compose.exists():
            return
        require(
            bool(PROJECT.fullmatch(self.project)),
            "Refusing cleanup of a non-private project",
        )
        for identity in self.command("ps", "-aq").splitlines():
            record = object_value(json.loads(run(["docker", "inspect", identity]))[0])
            labels = object_value(object_value(record["Config"])["Labels"])
            require(
                labels.get("com.docker.compose.project") == self.project,
                "Resource ownership mismatch",
            )
        (self.root / "logs.txt").write_text(
            self.command("logs", "--no-color"), encoding="utf-8"
        )
        self.command("down", "--volumes", "--remove-orphans", timeout=90)
        remaining = run(
            [
                "docker",
                "ps",
                "-aq",
                "--filter",
                f"label=com.docker.compose.project={self.project}",
            ]
        )
        require(not remaining, "Owned containers remain")
        for kind in ("volume", "network"):
            require(
                not run(
                    [
                        "docker",
                        kind,
                        "ls",
                        "-q",
                        "--filter",
                        f"label=com.docker.compose.project={self.project}",
                    ]
                ),
                "Owned Docker resources remain",
            )
        # Expanded Compose contains only ephemeral synthetic credentials; retain
        # the redacted caps/artifact report rather than those credential values.
        self.compose.unlink()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    arguments = parser.parse_args()
    artifact = Artifact.read(arguments.artifact)
    stand = Runtime(artifact, arguments.output)
    try:
        stand.prepare()
        stand.start()
        result = stand.sample_idle()
        result.update(
            image_id=artifact.image_id,
            source_revision=artifact.source_revision,
            phase=artifact.phase,
            project=stand.project,
            caps=CAPS,
        )
        (stand.root / "idle-summary.json").write_text(
            json.dumps(result, indent=2), encoding="utf-8"
        )
        require(
            result["worker_idle_passed"] is True,
            "Idle hypothesis failed; measured evidence retained",
        )
    finally:
        stand.cleanup()


if __name__ == "__main__":
    main()
