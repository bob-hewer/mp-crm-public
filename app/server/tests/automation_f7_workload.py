"""Real-HTTP F7 workload and ordinary ACL setup, never an in-process CRM runner.

The dispatcher is open-loop: a full in-flight budget records a missed admission
instead of waiting and hiding overload. No runtime starts when this is imported.
"""

from __future__ import annotations

import math
import time
from collections import Counter, defaultdict
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import asdict, dataclass
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import UUID

import httpx

from tests.automation_f7_runtime import StandError, object_value, require
from tests.automation_f7_seed import fixture_id

if TYPE_CHECKING:
    from collections.abc import Sequence

RATE = 20
IN_FLIGHT = 8
LOAD_SECONDS = 300
SAVE_P95_MS = 500
DEGRADATION_RATIO = 1.20
PAGE_SIZE = 50
UPDATED_VERSION = 2
WARMUP_SECONDS = 60
ORDINARY_EMAIL = "f7-ordinary@example.test"
ACTION_ID = UUID("f7000002-0000-0000-0000-000000000001")
# Exactly 35/10/15/35/5 percent in every consecutive twenty requests.
MIX = (
    "query",
    "update",
    "create",
    "query",
    "update",
    "detail",
    "update",
    "query",
    "create",
    "update",
    "query",
    "update",
    "detail",
    "query",
    "create",
    "update",
    "query",
    "update",
    "query",
    "action",
)
UPDATE_SLOTS = tuple(index for index, route in enumerate(MIX) if route == "update")


def response_object(response: httpx.Response) -> dict[str, object]:
    response.raise_for_status()
    value: object = response.json()
    return object_value(value)


def login(client: httpx.Client, email: str, password: str) -> dict[str, object]:
    result = response_object(
        client.post("/api/auth/login", json={"email": email, "password": password})
    )
    token = result.get("csrfToken")
    require(isinstance(token, str) and bool(token), "Login did not return CSRF token")
    client.headers["X-CSRF-Token"] = str(token)
    return object_value(result["user"])


def client_for(origin: str) -> httpx.Client:
    require(
        origin.startswith("http://127.0.0.1:"), "Only isolated localhost API allowed"
    )
    return httpx.Client(
        base_url=origin,
        headers={"Origin": origin},
        trust_env=False,
        timeout=10,
        limits=httpx.Limits(
            max_connections=IN_FLIGHT, max_keepalive_connections=IN_FLIGHT
        ),
    )


def permissions() -> list[dict[str, str]]:
    # No administrator flag or $admin.* capabilities, including automations.
    return [
        {"objectKey": key, "action": action, "scope": "all"}
        for key, actions in (
            ("F7Parent", ("read",)),
            ("F7Child", ("read", "create", "update")),
        )
        for action in actions
    ]


def action_definition() -> dict[str, object]:
    return {
        "name": "F7 ordinary record action",
        "trigger": {
            "kind": "action",
            "object_key": "F7Child",
            "config": {
                "action": {
                    "key": "f7-create-child",
                    "label": "F7 create child",
                    "object_key": "F7Child",
                    "scope": "record",
                    "mode": "button_api",
                }
            },
        },
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "create",
                    "kind": "create",
                    "label": "Create child",
                    "config": {
                        "objectKey": "F7Child",
                        "values": {
                            "name": {"$ref": "input.record.values.name"},
                            "quantity": 7,
                        },
                    },
                },
                {
                    "id": "end",
                    "kind": "end",
                    "label": "End",
                    "config": {"result": {"$ref": "steps.create"}},
                },
            ],
            "edges": [
                {"source": "start", "target": "create"},
                {"source": "create", "target": "end"},
            ],
        },
    }


def prepare_acl(admin: httpx.Client, ordinary_password: str) -> dict[str, object]:
    """Setup only: actual IAM/authoring HTTP; no native grants or service calls."""
    user = response_object(
        admin.post(
            "/api/iam/users",
            json={
                "email": ORDINARY_EMAIL,
                "displayName": "F7 ordinary caller",
                "password": ordinary_password,
            },
        )
    )
    require(
        object_value(user["values"]).get("isSystemAdministrator") is False,
        "Synthetic load caller must be an ordinary user",
    )
    role = response_object(
        admin.post("/api/iam/roles", json={"values": {"name": "F7 workload"}})
    )
    path = f"/api/iam/roles/{role['id']}/permissions"
    current = response_object(admin.get(path))
    changed = response_object(
        admin.put(
            path,
            json={
                "expectedPolicyRevision": current["policyRevision"],
                "permissions": permissions(),
            },
        )
    )
    bound = response_object(
        admin.put(
            f"/api/iam/users/{user['id']}/roles/{role['id']}",
            json={
                "expectedPolicyRevision": changed["policyRevision"],
                "enabled": True,
            },
        )
    )
    workflow = "/api/workflows/" + str(ACTION_ID)
    response_object(
        admin.post(
            workflow,
            json={
                "expected_revision": 0,
                "name": "F7 ordinary record action",
                "draft": action_definition(),
            },
        )
    )
    response_object(admin.post(workflow + "/publish", json={"expected_revision": 1}))
    return {
        "user_id": user["id"],
        "role_id": role["id"],
        "policy_revision": bound["policyRevision"],
        "permissions": permissions(),
        "action_workflow_id": str(ACTION_ID),
    }


def ordinary_preflight(client: httpx.Client) -> dict[str, object]:
    account = response_object(client.get("/api/auth/me"))
    require(
        object_value(account["values"]).get("isSystemAdministrator") is False,
        "Measured caller acquired administrator authority",
    )
    denied: dict[str, int] = {}
    negatives: tuple[tuple[str, str, dict[str, object] | None], ...] = (
        ("GET", "/api/iam/users", None),
        ("GET", "/api/admin/configuration/export", None),
        (
            "POST",
            f"/api/workflows/{ACTION_ID}/invoke",
            {"idempotencyKey": "f7-denied", "inputs": {}},
        ),
        (
            "POST",
            "/api/operations/jobs/calculation-rebuilds",
            {
                "objectKey": "F7Parent",
                "fieldKey": "total",
                "runAutomations": False,
                "idempotencyKey": "f7-denied-rebuild",
            },
        ),
    )
    for method, path, body in negatives:
        result = client.request(method, path, json=body)
        require(
            result.status_code == HTTPStatus.FORBIDDEN,
            "Ordinary administrative negative failed",
        )
        denied[path] = result.status_code
    metadata = response_object(client.get("/api/metadata/objects/F7Child"))
    allowed = object_value(metadata["actions"])
    require(
        all(allowed.get(name) is True for name in ("read", "create", "update")),
        "Ordinary record ACL does not admit declared workload",
    )
    revision = metadata.get("modelRevision")
    require(isinstance(revision, str), "Effective metadata has no model revision")
    detail = response_object(
        client.get(f"/api/records/F7Child/{fixture_id('child', 0)}")
    )
    require(detail.get("version") == 1, "Seed child version changed before workload")
    response_object(
        client.post("/api/records/F7Parent/query", json={"limit": 50, "offset": 0})
    )
    catalogue = response_object(
        client.get(
            "/api/workflow-actions",
            params={
                "object_key": "F7Child",
                "surface": "record",
            },
        )
    )
    require(bool(catalogue.get("items")), "Ordinary record Action is unavailable")
    return {
        "user_id": account["id"],
        "model_revision": revision,
        "denied": denied,
        "action_catalogue": catalogue,
    }


@dataclass(frozen=True)
class RequestSpec:
    sequence: int
    route: str
    method: str
    path: str
    body: dict[str, object] | None
    key: str | None = None


def request_spec(sequence: int, model_revision: str) -> RequestSpec:
    require(
        0 <= sequence < RATE * LOAD_SECONDS, "Request sequence exceeds declared fixture"
    )
    cycle, slot = divmod(sequence, len(MIX))
    route = MIX[slot]
    key = f"f7-load-{sequence}"
    if route == "query":
        return RequestSpec(
            sequence,
            route,
            "POST",
            "/api/records/F7Parent/query",
            {
                "limit": 50,
                "offset": cycle % 100 * 50,
                "sortField": "name",
                "sortDirection": "asc",
            },
        )
    if route == "detail":
        return RequestSpec(
            sequence,
            route,
            "GET",
            f"/api/records/F7Child/{fixture_id('child', 30_000 + cycle)}",
            None,
        )
    if route == "create":
        return RequestSpec(
            sequence,
            route,
            "POST",
            "/api/records/F7Child",
            {
                "modelRevision": model_revision,
                "values": {"name": key, "quantity": 17},
            },
            key,
        )
    if route == "update":
        index = cycle * len(UPDATE_SLOTS) + UPDATE_SLOTS.index(slot)
        return RequestSpec(
            sequence,
            route,
            "PATCH",
            f"/api/records/F7Child/{fixture_id('child', index)}",
            {
                "modelRevision": model_revision,
                "expectedVersion": 1,
                "values": {"quantity": 1_000 + index},
            },
        )
    return RequestSpec(
        sequence,
        route,
        "POST",
        f"/api/workflow-actions/{ACTION_ID}/invoke",
        {
            "objectKey": "F7Child",
            "recordIds": [str(fixture_id("child", 40_000 + cycle))],
            "surface": "record",
            "idempotencyKey": key,
        },
        key,
    )


@dataclass(frozen=True)
class Sample:
    sequence: int
    route: str
    scheduled_ns: int
    dispatched_ns: int
    finished_ns: int
    scheduled_wall_ns: int
    status: int | None
    error: str | None
    result_id: str | None = None

    @property
    def latency_ms(self) -> float:
        # Include local admission/dispatch lag, preventing coordinated omission.
        return (self.finished_ns - self.scheduled_ns) / 1_000_000


def send(client: httpx.Client, spec: RequestSpec, scheduled: int, wall: int) -> Sample:
    dispatched = time.monotonic_ns()
    status: int | None = None
    identity: str | None = None
    error: str | None = None
    try:
        response = client.request(
            spec.method,
            spec.path,
            json=spec.body,
            headers={"Idempotency-Key": spec.key} if spec.key else None,
        )
        status = response.status_code
        body = response_object(response)
        if spec.route == "query":
            items = body.get("items")
            require(
                isinstance(items, list)
                and len(cast("list[object]", items)) == PAGE_SIZE,
                "Query page shape mismatch",
            )
        elif spec.route == "action":
            identity = str(UUID(str(body.get("runId"))))
        else:
            identity = str(UUID(str(body.get("id"))))
            if spec.route == "update":
                require(
                    body.get("version") == UPDATED_VERSION,
                    "PATCH did not make exactly one source version",
                )
                require(
                    spec.body is not None
                    and object_value(body["values"]).get("quantity")
                    == object_value(spec.body["values"])["quantity"],
                    "PATCH stored value mismatch",
                )
    except (httpx.HTTPError, StandError, ValueError, KeyError) as exc:
        error = type(
            exc
        ).__name__  # Raw response data/credentials never enter sample errors.
    return Sample(
        spec.sequence,
        spec.route,
        scheduled,
        dispatched,
        time.monotonic_ns(),
        wall,
        status,
        error,
        identity,
    )


def percentile(values: Sequence[float], quantile: float) -> float:
    require(
        bool(values) and 0 < quantile <= 1, "Cannot compute percentile of empty samples"
    )
    ordered = sorted(values)
    return ordered[math.ceil(len(ordered) * quantile) - 1]


def summarize(samples: Sequence[Sample], seconds: float) -> dict[str, object]:
    groups: dict[str, list[Sample]] = defaultdict(list)
    for sample in samples:
        groups[sample.route].append(sample)
        groups["overall"].append(sample)
    result: dict[str, object] = {}
    for route, rows in groups.items():
        admitted = [row for row in rows if row.dispatched_ns > 0]
        successes = [row for row in admitted if row.error is None]
        latencies = [row.latency_ms for row in successes]
        result[route] = {
            "offered": len(rows),
            "admitted": len(admitted),
            "successes": len(successes),
            "errors": dict(Counter(row.error for row in rows if row.error)),
            "success_rps": len(successes) / seconds,
            "p95_ms": percentile(latencies, 0.95) if latencies else None,
            "p99_ms": percentile(latencies, 0.99) if latencies else None,
            "dispatch_p99_ms": percentile(
                [
                    (row.dispatched_ns - row.scheduled_ns) / 1_000_000
                    for row in admitted
                ],
                0.99,
            )
            if admitted
            else None,
        }
    return result


def drive(
    client: httpx.Client, model_revision: str, *, seconds: int = LOAD_SECONDS
) -> dict[str, object]:
    require(seconds == LOAD_SECONDS, "Acceptance window is fixed at 300 seconds")
    start, wall = time.monotonic_ns(), time.time_ns()
    interval = 1_000_000_000 // RATE
    samples: list[Sample] = []
    outstanding: set[Future[Sample]] = set()
    with ThreadPoolExecutor(
        max_workers=IN_FLIGHT, thread_name_prefix="f7-http"
    ) as executor:
        for sequence in range(RATE * seconds):
            scheduled = start + sequence * interval
            wait = (scheduled - time.monotonic_ns()) / 1_000_000_000
            if wait > 0:
                time.sleep(wait)
            completed = {future for future in outstanding if future.done()}
            samples.extend(future.result() for future in completed)
            outstanding.difference_update(completed)
            spec = request_spec(sequence, model_revision)
            if len(outstanding) >= IN_FLIGHT:
                samples.append(
                    Sample(
                        sequence,
                        spec.route,
                        scheduled,
                        0,
                        time.monotonic_ns(),
                        wall + sequence * interval,
                        None,
                        "in_flight_budget",
                    )
                )
            else:
                outstanding.add(
                    executor.submit(
                        send, client, spec, scheduled, wall + sequence * interval
                    )
                )
        samples.extend(future.result() for future in outstanding)
    finished = time.monotonic_ns()
    samples.sort(key=lambda row: row.sequence)
    require(len(samples) == RATE * seconds, "Lost an offered request sample")
    return {
        "start_monotonic_ns": start,
        "start_wall_ns": wall,
        "finished_monotonic_ns": finished,
        "offered_seconds": seconds,
        "drain_seconds": max(0.0, (finished - start) / 1_000_000_000 - seconds),
        "rate": RATE,
        "in_flight_cap": IN_FLIGHT,
        "mix": dict(Counter(MIX)),
        "summary": summarize(samples, seconds),
        "samples": [asdict(row) for row in samples],
    }


def read_only_warmup(client: httpx.Client, *, seconds: int = WARMUP_SECONDS) -> None:
    require(seconds >= WARMUP_SECONDS, "Warmup must be at least sixty seconds")
    # Same query/detail traffic in both phases; no snapshot-altering hidden saves.
    deadline, index = time.monotonic() + seconds, 0
    while time.monotonic() < deadline:
        response_object(
            client.post(
                "/api/records/F7Parent/query",
                json={"limit": 50, "offset": index % 100 * 50},
            )
        )
        response_object(
            client.get(
                f"/api/records/F7Child/{fixture_id('child', 30_000 + index % 10_000)}"
            )
        )
        index += 1
        time.sleep(1 / RATE * 2)


def compare(baseline: dict[str, object], mixed: dict[str, object]) -> dict[str, object]:
    checks: dict[str, object] = {}
    for route in (*dict.fromkeys(MIX), "overall"):
        first, second = object_value(baseline[route]), object_value(mixed[route])
        before, after = first.get("p95_ms"), second.get("p95_ms")
        require(
            isinstance(before, (int, float))
            and isinstance(after, (int, float))
            and before > 0,
            "Missing route percentile",
        )
        ratio = float(str(after)) / float(str(before))
        checks[route] = {
            "baseline_p95_ms": before,
            "mixed_p95_ms": after,
            "baseline_p95_pass": float(str(before)) <= SAVE_P95_MS,
            "ratio": ratio,
            "degradation_pass": ratio <= DEGRADATION_RATIO,
            "absolute_save_action_pass": float(str(after)) <= SAVE_P95_MS
            if route in {"create", "update", "action"}
            else None,
            "zero_errors": not first["errors"] and not second["errors"],
        }
    return checks


def replay_actions(
    client: httpx.Client, model_revision: str, samples: Sequence[dict[str, object]]
) -> int:
    replayed = 0
    for row in samples:
        if row["route"] == "action" and row["error"] is None:
            spec = request_spec(int(str(row["sequence"])), model_revision)
            result = response_object(client.post(spec.path, json=spec.body))
            require(
                result.get("runId") == row["result_id"],
                "Action replay created a different logical run",
            )
            replayed += 1
    return replayed
