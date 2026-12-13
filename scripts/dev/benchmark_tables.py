"""Exercise browser table reads on a disposable go-production Compose project."""

import argparse
import hashlib
import http.client
import json
import math
import os
import statistics
import subprocess
import sys
import threading
import time
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from concurrent.futures import ThreadPoolExecutor, wait
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

STAGES = ("low", "normal", "medium", "high", "overload")
MIXED_TABLES = {"BenchClient": 10, "BenchInvoice": 30, "BenchOrder": 100}
PROFILES = ("team", "audit", "full")
PAGE = 200
PREFIX = "/api/web/"


def levels(value):
    steps = tuple(int(item) for item in value.split(","))
    if len(steps) != len(STAGES) or sorted(set(steps)) != list(steps) or not 1 <= steps[0] <= steps[-1] <= 128:
        raise ValueError("Expected five increasing concurrency levels between 1 and 128")
    return steps


def response_stats(latencies, errors, seconds):
    ordered = sorted(latencies)
    result = {
        "requests": len(ordered) + sum(errors.values()),
        "errors": dict(errors),
        "ok_rps": round(len(ordered) / seconds, 2),
    }
    for p in (50, 95, 99, 100):
        index = math.ceil(len(ordered) * p / 100) - 1
        result[f"p{p}_ms"] = round(ordered[index], 2) if ordered else None
    return result


def resource_stats(samples, seconds):
    result = {}
    for service in [*samples[0], "total"]:
        def sample(row):
            if service == "total":
                return tuple(map(sum, zip(*row.values())))
            return row[service]

        cpu, memory = zip(*(sample(row) for row in samples))
        result[service] = {
            "cores": round((cpu[-1] - cpu[0]) / (seconds * 1_000_000), 3),
            "mean_mib": round(statistics.mean(memory) / 2**20, 1),
            "peak_mib": round(max(memory) / 2**20, 1),
        }
    return result


def cgroups():
    # The daemon must share the host's Linux cgroup v2 namespace.
    paths = {}
    for service in ("server", "db", "redis"):
        cid = compose("ps", "-q", service)
        pid = subprocess.check_output(["docker", "inspect", "-f", "{{.State.Pid}}", cid], text=True).strip()
        group = Path(f"/proc/{pid}/cgroup").read_text().split("0::")[-1].strip()
        if len(cid) != 64 or cid not in group:
            raise RuntimeError(f"Cannot locate the local Docker cgroup for {service}")
        paths[service] = Path("/sys/fs/cgroup") / group.lstrip("/")
    return paths


def sample_resources(paths):
    def read(path):
        cpu = dict(line.split() for line in (path / "cpu.stat").read_text().splitlines())
        memory = dict(line.split() for line in (path / "memory.stat").read_text().splitlines())
        working = int((path / "memory.current").read_text()) - int(memory["inactive_file"])
        return int(cpu["usage_usec"]), max(0, working)

    return {name: read(path) for name, path in paths.items()}


def objects(mixed=False):
    fields = {
        "name": {"type": "short_text"},
        "buyer": {"type": "relation"},
        "teams": {"type": "relation_many"},
        "label": {"type": "lookup", "settings": {"calculation": {"path": "buyer.name"}}},
        "amount": {"type": "expression", "settings": {
            "materialized": True, "expressionTemplate": {"source": "{rank} * 2"},
        }},
        "teamCount": {"type": "rollup", "settings": {
            "calculation": {"path": "teams.name", "aggregate": "count"},
        }},
        "rank": {"type": "integer"},
        "reference": {"type": "short_text"},
        "quantity": {"type": "integer"},
        "contacts": {"type": "multi_contact"},
    }
    fields.update({f"partner{i}": {"type": "relation"} for i in range(18)})
    fields.update({f"metric{i}": {"type": "integer"} for i in range(72)})
    relations = {key: {"targets": ["BenchBuyer"]} for key, spec in fields.items() if spec["type"] == "relation"}
    relations["teams"] = {"targets": ["Group"]}
    if mixed:
        fields["reference"]["settings"] = {"protected": True}
    definitions = {
        "BenchOffice": {"fields": {"city": {"type": "short_text"}}},
        "BenchBuyer": {
            "fields": {"phone": {"type": "short_text"}, "office": {"type": "relation"}},
            "relations": {"office": {"targets": ["BenchOffice"]}},
        },
    }
    for name, width in (MIXED_TABLES if mixed else {"BenchOrder": 100}).items():
        selected = list(fields)[:10]
        selected += [f"partner{i}" for i in range(width // 5 - 2)]
        selected += [f"metric{i}" for i in range(width - len(selected))]
        definitions[name] = {
            "fields": {key: fields[key] for key in selected},
            "relations": {key: relations[key] for key in selected if key in relations},
        }
    return definitions


def query(width, offset, mixed=False):
    request = {
        "relatedFields": ["buyer.phone", "buyer.office.city"],
        "sort": [{"field": "rank"}],
        "filter": {"field": "rank", "op": "gte", "value": offset},
        "limit": PAGE,
    }
    # The mixed workload lets the server select the readable columns.
    if not mixed:
        request["fields"] = list(objects()["BenchOrder"]["fields"])[:width]
    return request


def compose(*args):
    return subprocess.check_output(["docker", "compose", *args], text=True).strip()


def metadata(*args):
    return compose("exec", "-T", "server", "mpcrm", "metadata", *args)


class Browser:
    def __init__(self, port, profile=None):
        self.profile = profile
        self.conn = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
        self.headers = {"Origin": f"http://127.0.0.1:{port}", "Content-Type": "application/json"}

    def call(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        self.conn.request(method, PREFIX + path, data, self.headers)
        response = self.conn.getresponse()
        raw = response.read()
        if response.status not in (200, 201, 204):
            raise RuntimeError(f"{method} {path} returned {response.status}")
        for key, value in response.getheaders():
            if key.lower() == "set-cookie":
                cookie = SimpleCookie(value)
                if cookie and all(m.value for m in cookie.values()):
                    self.headers["Cookie"] = cookie.output(header="", sep=";").strip()
        return json.loads(raw) if raw else None

    def register(self, login, key=None):
        account = {"login": login, "password": "admin-test-1234"}
        registration = {**account, "invitationKey": key} if key else account
        self.call("POST", "iam/register", registration)
        self.headers["X-CSRF-Token"] = self.call("POST", "iam/login/challenge")["csrfToken"]
        self.headers["X-CSRF-Token"] = self.call("POST", "iam/login", account)["csrfToken"]
        return {"id": self.call("GET", "iam/session")["subjectId"]}

    def create(self, object_name, **values):
        return self.call("POST", "records/" + object_name, {"values": values})["id"]


def grants(roles, table=None):
    permissions = []
    for profile, role in roles.items():
        grant = {"roleId": role, "action": "read", "scope": "all"}
        if table:
            if profile == "team":
                grant["scope"] = "group"
            if len(roles) > 1:
                grant["fields"] = list(table["fields"])
        permissions.append(grant)
        if table and profile == "full":
            permissions.append({"roleId": role, "action": "protected_fields", "scope": "all"})
    return permissions


def seed(port, clients, rows, mixed):
    definitions = objects(mixed)
    profiles = PROFILES if mixed else ("team",)
    admin = Browser(port)
    if not admin.call("GET", "iam/register")["firstAdminAvailable"]:
        raise RuntimeError("The benchmark requires a fresh installation")
    admin.register("admin@admin.com")
    metadata("save", metadata("status"), json.dumps(definitions))
    browsers = []
    users = []
    for i in range(clients):
        browser = Browser(port, profiles[i % len(profiles)])
        login = f"reader{i}@example.com"
        invite = admin.call("POST", "admin/iam/invitations", {"login": login})
        key = parse_qs(urlsplit(invite["url"]).fragment)["invitationKey"][0]
        users.append(browser.register(login, key))
        browser.conn.close()
        browsers.append(browser)

    roles = {}
    for i, profile in enumerate(profiles):
        roles[profile] = admin.create("Role", name=f"Readers {profile}", key=f"read_{profile}",
                                      users=users[i::len(profiles)])
    team = admin.create("Group", name="Sales", users=users[::len(profiles)])
    for name in (*definitions, "Group"):
        acl = "admin/acl/" + name
        revision = admin.call("GET", acl)["revision"]
        table = definitions.get(name) if name in MIXED_TABLES else None
        policy = {"revision": revision, "grants": grants(roles, table)}
        if table:
            policy["groupField"] = "teams"
        admin.call("PUT", acl, policy)

    offices = [admin.create("BenchOffice", name=f"Office {i}", city=f"City {i}") for i in range(10)]
    buyers = [admin.create("BenchBuyer", name=f"Customer {i}", phone=f"+1202555{i:04d}",
                           officeId=offices[i % len(offices)]) for i in range(100)]
    for name in MIXED_TABLES if mixed else ("BenchOrder",):
        # Each threshold starts on a row outside the team profile.
        for rank in range(rows):
            if rank % 500 == 0:
                print(f"Creating {name} rows {rank}/{rows}", file=sys.stderr, flush=True)
            buyer = rank % len(buyers)
            values = {
                "name": f"{name} {rank}", "rank": rank, "quantity": rank % 100,
                "reference": f"{name}-{rank:08d}", "buyerId": buyers[buyer],
                "teams": [] if rank % 10 == 0 else [{"id": team}],
                "contacts": [{"kind": "email", "value": f"contact{buyer}@example.com", "label": "Office"}],
            }
            for key in definitions[name]["fields"]:
                if key.startswith("partner"):
                    index = int(key.removeprefix("partner"))
                    values[key + "Id"] = buyers[(buyer + index + 1) % len(buyers)]
                elif key.startswith("metric"):
                    values[key] = rank + int(key.removeprefix("metric"))
            admin.create(name, **values)
    admin.conn.close()
    # Do not let the timing of the first automatic statistics refresh after
    # these inserts determine which query plan the lower stages measure.
    compose("exec", "-T", "db", "sh", "-ec",
            'PGPASSWORD="$DB_PASSWORD" vacuumdb --analyze-only --schema=mpcrm_data '
            '-wq -h 127.0.0.1 -U "$DB_USER" -d "$DB_NAME"')
    return browsers


def expected_keys(width, table="BenchOrder", profile=None):
    keys = set()
    for name, spec in list(objects(mixed=bool(profile))[table]["fields"].items())[:width]:
        if profile in ("team", "audit") and name == "reference":
            continue
        if spec["type"] == "relation":
            keys.update((name + "Id", name + "Name"))
        else:
            keys.add(name)
    return keys


def verify_page(page, width, offset, table, profile):
    keys = expected_keys(width, table, profile)
    ranks = [i for i in range(offset, offset + PAGE * 2)
             if profile in ("audit", "full") or i % 10][:PAGE]
    if len(page["items"]) != PAGE or not page.get("nextCursor"):
        raise ValueError("Expected a complete page with a continuation")
    for item, rank in zip(page["items"], ranks):
        row = item["values"]
        if set(row) != keys:
            raise ValueError(f"Incorrect projection in {table} for {profile} at rank {rank}: {set(row) ^ keys}")
        expected = {
            "rank": rank, "label": f"Customer {rank % 100}", "amount": str(rank * 2),
            "teamCount": "1" if rank % 10 else "0", "name": f"{table} {rank}",
            "buyerName": f"Customer {rank % 100}",
        }
        if "reference" in keys:
            expected["reference"] = f"{table}-{rank:08d}"
        if width == 100:
            expected.update(metric71=rank + 71, partner17Name=f"Customer {(rank+18) % 100}")
        if any(row.get(k) != v for k, v in expected.items()) or item["relatedValues"] != {
            "buyer.phone": f"+1202555{rank % 100:04d}", "buyer.office.city": f"City {rank % 10}",
        }:
            raise ValueError(f"Incorrect row, calculation or related fields at rank {rank}")


def prepare(browser, width, rows, table, mixed):
    path = f"{PREFIX}records/{table}/query"
    cases = []
    for offset in range(4):
        start = offset * (rows // 50) * 10
        data = json.dumps(query(width, start, mixed)).encode()
        browser.conn.request("POST", path, data, browser.headers)
        response = browser.conn.getresponse()
        raw = response.read()
        if response.status != 200:
            raise RuntimeError(f"Query returned HTTP {response.status}")
        verify_page(json.loads(raw), width, start, table, browser.profile if mixed else None)
        # Only readers in the same profile share a reference page.
        cases.append((table, path, data, page_digest(raw)))
    browser.conn.close()
    return cases


def page_digest(raw):
    items, separator, cursor = raw.rpartition(b',"nextCursor":"')
    if not separator or not cursor.rstrip().endswith(b'"}'):
        raise ValueError("Missing or incomplete continuation")
    return hashlib.sha256(items).digest()


@dataclass
class Samples:
    latencies: list = field(default_factory=list)
    errors: Counter = field(default_factory=Counter)
    size: int = 0

    def merge(self, other):
        self.latencies.extend(other.latencies)
        self.errors.update(other.errors)
        self.size += other.size

    def report(self, elapsed):
        stats = response_stats(self.latencies, self.errors, elapsed)
        stats["mean_bytes"] = round(self.size / len(self.latencies)) if self.latencies else None
        return stats


def request_report(results, elapsed):
    total = Samples()
    for sample in results.values():
        total.merge(sample)
    report = total.report(elapsed)
    if len(results) > 1:
        report["breakdown"] = [
            {"object": table, "role": role, **sample.report(elapsed)}
            for (table, role), sample in sorted(results.items())
        ]
    return report


def run_reader(browser, cases, number, start, deadline):
    results = defaultdict(Samples)
    start.wait()
    while time.monotonic() < deadline[0]:
        table, path, data, digest = cases[number % len(cases)]
        sample = results[table, browser.profile]
        number += 1
        before = time.monotonic()
        try:
            browser.conn.request("POST", path, data, browser.headers)
            response = browser.conn.getresponse()
            raw = response.read()
            elapsed = time.monotonic() - before
            if response.status != 200:
                sample.errors[str(response.status)] += 1
            elif page_digest(raw) != digest:
                sample.errors["wrong_page"] += 1
            else:
                sample.latencies.append(elapsed * 1000)
                sample.size += len(raw)
        except ValueError:
            sample.errors["invalid_response"] += 1
        except (OSError, http.client.HTTPException) as exc:
            sample.errors[type(exc).__name__] += 1
            browser.conn.close()
    # A reader may sit out other stages for longer than the HTTP idle timeout.
    browser.conn.close()
    return results


def measure(paths, name, seconds, browsers=(), cases=(), width=None):
    ready = threading.Barrier(len(browsers) + 1, timeout=30)
    deadline = []
    results = defaultdict(Samples)
    with ThreadPoolExecutor(max_workers=max(1, len(browsers))) as pool:
        workers = [pool.submit(run_reader, b, cases[b.profile], i, ready, deadline)
                   for i, b in enumerate(browsers)]
        samples = [sample_resources(paths)]
        cpu_start = time.process_time()
        start = time.monotonic()
        deadline.append(start + seconds)
        ready.wait()
        if workers:
            pending = workers
            while pending:
                _, pending = wait(pending, timeout=0.2)
                samples.append(sample_resources(paths))
        else:
            while time.monotonic() < deadline[0]:
                time.sleep(max(0, min(0.2, deadline[0] - time.monotonic())))
                samples.append(sample_resources(paths))
        elapsed = time.monotonic() - start
        driver = (time.process_time() - cpu_start) / elapsed
        for worker in workers:
            for key, sample in worker.result().items():
                results[key].merge(sample)

    report = {
        "stage": name, "fields": width, "clients": len(browsers), "seconds": round(elapsed, 3),
        "driver_cores": round(driver, 3), "resources": resource_stats(samples, elapsed),
    }
    if browsers:
        report.update(request_report(results, elapsed))
    print(json.dumps(report), flush=True)
    return report


def summary_row(row):
    total = row["resources"]["total"]
    times = " ".join(str(row[key] if row[key] is not None else "-").rjust(7)
                     for key in ("p50_ms", "p95_ms", "p99_ms"))
    return (f"{row['fields']:6} {row['stage']:9} {row['clients']:7} {row['ok_rps']:6.1f} "
            f"{times} {total['cores']:7.2f} {total['peak_mib']:9.1f} {sum(row['errors'].values()):7}")


def mixed_latencies(reports):
    header = "Object       Role   p95 ms " + " ".join(f"{r['stage']:>9}" for r in reports)
    lines = [header]
    by_pair = {(name, role): [] for name in MIXED_TABLES for role in PROFILES}
    for report in reports:
        rows = {(r["object"], r["role"]): r["p95_ms"] for r in report.get("breakdown", [])}
        if rows.keys() != by_pair.keys():
            raise ValueError(f"Incomplete table or role coverage in {report['stage']}. Increase --seconds.")
        for pair, value in rows.items():
            by_pair[pair].append(str(value if value is not None else "-").rjust(9))
    for (name, role), values in by_pair.items():
        lines.append(f"{name:12} {role:6}        " + " ".join(values))
    return lines


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clients", type=levels)
    parser.add_argument("--mixed", action="store_true", help="Interleave three tables and three access profiles")
    parser.add_argument("--seconds", type=int, default=15)
    parser.add_argument("--rows", type=int, default=1000)
    args = parser.parse_args()
    if not args.clients:
        args.clients = (3, 6, 12, 24, 96) if args.mixed else (1, 4, 8, 24, 96)
    if args.mixed and args.clients[0] < len(PROFILES):
        parser.error("Use at least three simultaneous clients for the mixed workload")
    if not 1 <= args.seconds <= 600 or not 600 <= args.rows <= 100000:
        parser.error("Use 1–600 seconds and 600–100000 records per table")
    if not os.getenv("COMPOSE_PROJECT_NAME", "").startswith("mpcrm-go-production-"):
        parser.error("Use scripts/ci/test-go-production.sh IMAGE --benchmark")
    port = int(os.environ["MPCRM_TEST_PORT"])
    if compose("port", "server", "3200") != f"127.0.0.1:{port}":
        parser.error("Unexpected server address")
    paths = cgroups()
    version = compose("exec", "-T", "server", "mpcrm", "version")
    print(json.dumps({
        "version": version, "rows": args.rows, "page": PAGE, "clients": args.clients,
        "workload": "mixed" if args.mixed else "projection",
        "seconds": args.seconds, "host_cpus": os.cpu_count(),
        "cpu_max": {name: (p / "cpu.max").read_text().strip() for name, p in paths.items()},
        "memory_max": {name: (p / "memory.max").read_text().strip() for name, p in paths.items()},
    }), flush=True)
    pause = min(5, args.seconds)
    measure(paths, "empty", pause)
    browsers = seed(port, args.clients[-1], args.rows, args.mixed)
    measure(paths, "seeded", pause)
    reports = []
    stages = [*zip(STAGES, args.clients), ("recovery", args.clients[0])]
    series = ("mixed",) if args.mixed else (10, 100)
    for width in series:
        cases = {}
        tables = MIXED_TABLES if args.mixed else {"BenchOrder": width}
        for browser in browsers[:len(PROFILES) if args.mixed else 1]:
            pages = [prepare(browser, n, args.rows, table, args.mixed) for table, n in tables.items()]
            # Interleave objects at each filter threshold. Clients start on different objects.
            cases[browser.profile] = [case for group in zip(*pages) for case in group]
        for stage, clients in stages:
            reports.append(measure(paths, stage, args.seconds, browsers[:clients], cases, width))
        measure(paths, "idle", pause, width=width)

    print("Fields Stage     Clients   OK/s  p50 ms  p95 ms  p99 ms   Cores  Peak MiB  Errors")
    for row in reports:
        print(summary_row(row))
    if args.mixed:
        print(*mixed_latencies(reports), sep="\n")
    return int(any(row["errors"] or not row["requests"] for row in reports))


if __name__ == "__main__":
    sys.exit(main())
