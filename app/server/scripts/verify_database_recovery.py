"""Run the bounded PostgreSQL outage/recovery acceptance scenario."""

import argparse
import json
import os
import subprocess
import sys
import time
import uuid
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path
from typing import Never

import httpx

SERVER_ROOT = Path(__file__).parents[1]
COMPOSE_FILES = ("compose.test.yaml", "compose.recovery.yaml")
LIVE_BODY = {"status": "ok", "service": "mp-crm-python"}
READY_BODY = {"status": "ok", "checks": {"database": "ok"}}
REQUEST_LIMIT_SECONDS = 5
IDENTITY_VALUE_COUNT = 4


class RecoveryError(RuntimeError):
    """Describe a failed bounded recovery acceptance step."""


def fail(message: str) -> Never:
    """Raise a scenario failure without weakening call-site diagnostics."""
    raise RecoveryError(message)


class DockerCompose:
    """Run only the uniquely named Compose project for this acceptance scenario."""

    def __init__(self) -> None:
        self.project = f"mp-crm-python-recovery-{uuid.uuid4().hex[:12]}"
        self._files = tuple(str(SERVER_ROOT / name) for name in COMPOSE_FILES)
        self._env = {
            **os.environ,
            "BOOTSTRAP_ADMIN_EMAIL": "recovery@example.test",
            "BOOTSTRAP_ADMIN_DISPLAY_NAME": "Recovery test administrator",
            "BOOTSTRAP_ADMIN_PASSWORD": uuid.uuid4().hex + uuid.uuid4().hex,
        }

    def _run(
        self, arguments: Sequence[str], *, timeout: int
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(  # noqa: S603 -- fixed Docker command list.
            arguments,
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=self._env,
        )

    def compose(self, arguments: Sequence[str], *, timeout: int = 60) -> str:
        command = ["docker", "compose", "--env-file", "/dev/null", "-p", self.project]
        for compose_file in self._files:
            command.extend(["-f", compose_file])
        result = self._run([*command, *arguments], timeout=timeout)
        if result.returncode != 0:
            message = f"compose {' '.join(arguments)} failed: {result.stderr}"
            fail(message)
        return result.stdout

    def inspect_server(self) -> tuple[str, str, str, str]:
        container_id = self.compose(["ps", "-a", "-q", "server"], timeout=10).strip()
        if not container_id:
            fail("server container identity is unavailable")
        templates = (
            "{{.Id}}",
            "{{.State.StartedAt}}",
            "{{.State.Pid}}",
            "{{.RestartCount}}",
        )
        values: list[str] = []
        for template in templates:
            result = self._run(
                ["docker", "inspect", "--format", template, container_id],
                timeout=10,
            )
            if result.returncode != 0:
                message = f"server identity inspection failed: {result.stderr}"
                fail(message)
            values.append(result.stdout.strip())
        if len(values) != IDENTITY_VALUE_COUNT:
            fail("server identity inspection returned an unexpected shape")
        return values[0], values[1], values[2], values[3]

    def wait_for_shutdown(self, container_id: str) -> None:
        """The process must stop after it loses its database-owned presence."""
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            state = self._run(
                ["docker", "inspect", "--format", "{{.State.Status}}", container_id],
                timeout=10,
            )
            if state.returncode != 0:
                fail("Cannot inspect the isolated API container during database outage")
            if state.stdout.strip() == "exited":
                return
            time.sleep(0.25)
        fail("API did not stop after losing runtime ownership")


def request(
    client: httpx.Client, url: str, path: str, status: int, body: object
) -> float:
    """Issue one bounded HTTP request and verify its exact response contract."""
    started = time.monotonic()
    response = client.get(f"{url}{path}")
    elapsed = time.monotonic() - started
    if (
        elapsed >= REQUEST_LIMIT_SECONDS
        or response.status_code != status
        or response.json() != body
    ):
        message = f"unexpected {path} response during recovery scenario"
        fail(message)
    return elapsed


def wait_for(client: httpx.Client, url: str, status: int, body: object) -> None:
    """Poll one expected response within a bounded recovery window."""
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            request(client, url, "/api/health/ready", status, body)
        except (httpx.HTTPError, RecoveryError):
            time.sleep(0.25)
        else:
            return
    fail("timed out waiting for expected readiness")


def published_port(compose: DockerCompose) -> str:
    """Return the dynamically published server HTTP port."""
    output = compose.compose(["port", "server", "3201"], timeout=10).strip()
    return output.rsplit(":", maxsplit=1)[-1]


def main(argv: Sequence[str] | None = None) -> None:
    """Verify fail-closed shutdown on database loss and a clean readmission."""
    argparse.ArgumentParser().parse_args(argv)
    compose = DockerCompose()
    scenario_error: BaseException | None = None
    try:
        compose.compose(["up", "--wait", "-d", "postgres"], timeout=120)
        compose.compose(["build", "server"], timeout=180)
        compose.compose(
            [
                "run",
                "--rm",
                "--no-deps",
                "-T",
                "-e",
                "BOOTSTRAP_ADMIN_EMAIL",
                "-e",
                "BOOTSTRAP_ADMIN_DISPLAY_NAME",
                "-e",
                "BOOTSTRAP_ADMIN_PASSWORD",
                "server",
                "mp-crm-install",
            ],
            timeout=120,
        )
        compose.compose(["up", "-d", "server"], timeout=120)
        url = f"http://127.0.0.1:{published_port(compose)}"
        with httpx.Client(timeout=REQUEST_LIMIT_SECONDS, trust_env=False) as client:
            wait_for(client, url, 200, READY_BODY)
            identity = compose.inspect_server()
            request(client, url, "/api/health/live", 200, LIVE_BODY)
            for _ in range(2):
                request(client, url, "/api/health/ready", 200, READY_BODY)
            compose.compose(["stop", "postgres"], timeout=30)
            compose.wait_for_shutdown(identity[0])
            compose.compose(["up", "--wait", "-d", "postgres"], timeout=120)
            compose.compose(["start", "server"], timeout=30)
            url = f"http://127.0.0.1:{published_port(compose)}"
            wait_for(client, url, 200, READY_BODY)
            for _ in range(3):
                request(client, url, "/api/health/live", 200, LIVE_BODY)
                request(client, url, "/api/health/ready", 200, READY_BODY)
            recovered = compose.inspect_server()
            if recovered[0] != identity[0] or recovered[1] == identity[1]:
                fail("Expected a new API process admitted in the same container")
        sys.stdout.write(
            json.dumps({"project": compose.project, "result": "passed"}) + "\n"
        )
    except BaseException as error:
        scenario_error = error
        with suppress(RecoveryError):
            sys.stderr.write(compose.compose(["logs", "--tail", "40", "server"]))
        raise
    finally:
        try:
            compose.compose(["down", "--volumes", "--remove-orphans"], timeout=60)
        except RecoveryError:
            if scenario_error is None:
                raise


if __name__ == "__main__":
    main()
