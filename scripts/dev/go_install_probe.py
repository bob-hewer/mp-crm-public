"""Loopback probes for an isolated Go installation, restarts and release transitions."""

import argparse
import errno
import json
import socket
import subprocess
import sys
from contextlib import ExitStack
from http.client import HTTPConnection
from http.cookiejar import MozillaCookieJar
from pathlib import Path
from urllib.request import HTTPCookieProcessor, HTTPHandler, ProxyHandler, Request, build_opener


def select_port(requested: str) -> int:
    if requested and (
        not requested.isascii() or not requested.isdigit() or not 1 <= int(requested) <= 65535
    ):
        raise SystemExit("Expected a port number from 1 to 65535")
    ports = [int(requested)] if requested else range(3300, 65536, 100)
    for port in ports:
        with socket.socket() as sock:
            try:
                sock.bind(("127.0.0.1", port))
            except OSError as err:
                if err.errno == errno.EADDRINUSE:
                    continue
                raise
            return port
    raise SystemExit("No free loopback port for the Go container test")


def recovery_handler(processes):
    # The recovered project deliberately publishes no ports. Carry each HTTP
    # exchange to its own loopback listener without changing the trusted Host.
    class RecoveryConnection(HTTPConnection):
        def connect(self):
            self.sock, other = socket.socketpair()
            self.sock.settimeout(self.timeout)
            with other:
                processes.enter_context(subprocess.Popen(
                    ["docker", "compose", "exec", "-T", "server", "timeout", "20", "nc", "127.0.0.1", "3200"],
                    stdin=other, stdout=other,
                ))

    class RecoveryHandler(HTTPHandler):
        def http_open(self, request):
            return self.do_open(RecoveryConnection, request)

    return RecoveryHandler()


def check_browser(stage: str, address: str, temporary: Path, marker: str, host: str, *handlers) -> None:
    # Production tests connect directly. Development tests send the configured
    # virtual host through Caddy. Neither should use a workstation proxy.
    ip, _, port = address.partition(":")
    if ip != "127.0.0.1" or not port.isdigit() or not 1 <= int(port) <= 65535:
        raise SystemExit("Expected a loopback listener at 127.0.0.1:PORT")
    jar = MozillaCookieJar(str(temporary / "browser.cookies"))
    client = build_opener(ProxyHandler({}), HTTPCookieProcessor(jar), *handlers)
    saved = temporary / "browser-record.json"
    account = {"login": "admin@admin.com", "password": "admin-test-1234"}
    response_headers = {}

    def call(path, *, method="GET", body=None, csrf=None, status=200, binary=False):
        headers = {"Host": host, "Origin": f"http://{host}"}
        if csrf:
            headers["X-CSRF-Token"] = csrf
        data = None
        if isinstance(body, bytes):
            headers["Content-Type"] = "application/octet-stream"
            data = body
        elif body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        req = Request(f"http://{address}/api/web/{path}", data=data, headers=headers, method=method)
        with client.open(req, timeout=15) as response:
            assert response.status == status, (method, path, response.status)
            response_headers.clear()
            response_headers.update((key.lower(), value) for key, value in response.headers.items())
            raw = response.read()
            if binary:
                return raw
            return json.loads(raw) if raw else None

    if stage == "setup":
        assert call("iam/auth") == {"state": "setup_required"}
        assert call("iam/register") == {"firstAdminAvailable": True}
        call("iam/register", method="POST", body=account, status=201)
    if stage in ("setup", "recovery"):
        assert call("iam/auth") == {"state": "login_required"}
        token = call("iam/login/challenge", method="POST")["csrfToken"]
        token = call("iam/login", method="POST", body=account, csrf=token)["csrfToken"]
    if stage == "setup":
        row = call(
            "records/ContainerSave",
            method="POST",
            body={"values": {"name": marker}},
            csrf=token,
            status=201,
        )
        # Drafts are authoritative in Redis. Cache maintenance must leave
        # this unsaved edit intact across both ordinary and paused restarts.
        draft = call("records/ContainerSave/drafts", method="POST", csrf=token, status=201)
        call(
            "records/ContainerSave/drafts/" + draft["id"],
            method="PATCH",
            body={"revision": draft["revision"], "values": {"name": marker + "-draft"}},
            csrf=token,
        )
        saved.write_text(json.dumps({"id": row["id"], "draft": draft["id"], "subject": call("iam/auth")["subjectId"]}))
        jar.save(ignore_discard=True)
    elif stage != "recovery":
        jar.load(ignore_discard=True)

    record = json.loads(saved.read_text())
    session = call("iam/auth")
    assert session["state"] == "authenticated" and session["subjectId"] == record["subject"]
    assert call("iam/register") == {"firstAdminAvailable": False}
    assert call("admin/metadata")["revision"]
    assert call("records/ContainerSave/" + record["id"])["values"]["name"] == marker
    draft = call("records/ContainerSave/drafts/" + record["draft"])
    assert draft["values"]["name"] == marker + "-draft"

    if stage == "legacy-reminder":
        task = call(
            "records/Task",
            method="POST",
            body={"values": {
                "name": "Upgrade reminder", "assigneeId": session["subjectId"],
                "start": "2099-01-01T10:00:00Z", "reminderMinutes": 15,
            }},
            csrf=session["csrfToken"],
            status=201,
        )
        record["task"] = task["id"]
        saved.write_text(json.dumps(record))
    if stage in ("legacy-reminder", "extend-reminder", "check-reminder"):
        path = "records/Task/" + record["task"]
        task = call(path)
        assert task["values"]["reminderMinutes"] == 15
        if stage == "extend-reminder":
            assert task["values"].get("reminderOffsets") in (None, [])
            call(path, method="PATCH", csrf=session["csrfToken"],
                 body={"version": task["version"], "values": {"reminderOffsets": ["30"]}})
            task = call(path)
        if stage != "legacy-reminder":
            assert task["values"]["reminderMinutes"] == 15
            assert task["values"]["reminderOffsets"] == ["30"]

    if stage in ("settings", "trial", "recovery"):
        rows = {row["name"]: row for row in call("admin/environment")}
        revision = json.loads(response_headers["etag"])
        origin = "https://approved.example.org"
        if stage == "recovery":
            assert revision == record["settings"]
            assert not any(key.startswith("x-settings-") for key in response_headers)
            assert rows["WORKFLOW_HTTP_ORIGINS"]["value"] == origin
            assert rows["WORKFLOW_HTTP_ORIGINS"]["original"]["value"] == "https://source.example.org"
            assert rows["GOOGLE_OAUTH_CLIENT_ID"]["value"] == "saved-client"
            assert rows["YANDEX_OAUTH_CLIENT_ID"]["value"] == "source-client"
            for provider, source in (("GOOGLE", "override"), ("YANDEX", "process")):
                row = rows[provider + "_OAUTH_CLIENT_SECRET"]
                assert row["source"] == source and row["configured"] and row["oauthReady"]
                assert "value" not in row and row["pending"] is None
            assert "fixture-secret" not in json.dumps(rows)
            assert call("admin/workflows/http-origins")["origins"] == [origin]
            return
        changes = ({"WORKFLOW_HTTP_ORIGINS": origin, "GOOGLE_OAUTH_CLIENT_ID": "saved-client",
                    "GOOGLE_OAUTH_CLIENT_SECRET": "fixture-secret-google"} if stage == "settings" else
                   {"HTTP_TRUSTED_ORIGIN": "https://pending.example.org", "GOOGLE_OAUTH_CLIENT_ID": "trial-client"})
        result = call("admin/environment", method="PUT", status=202, csrf=session["csrfToken"],
                      body={"revision": revision, "changes": [{"name": k, "value": v} for k, v in changes.items()]})
        if stage == "settings":
            record["settings"] = result["revision"]
            saved.write_text(json.dumps(record))
        else:
            assert result["loginOrigin"] == changes["HTTP_TRUSTED_ORIGIN"]
        return

    # Read pre-existing files through the same session before writing on each
    # release. An intact database alone cannot prove storage compatibility.
    writes = record.get("writes", [])
    if stage == "write":
        name = f"{marker}-{len(writes)}"
        receipt = call(
            "attachments?object=ContainerSave&field=files&name=transition.txt",
            method="POST",
            body=name.encode(),
            csrf=session["csrfToken"],
            status=201,
        )
        row = call(
            "records/ContainerSave",
            method="POST",
            body={"values": {"name": name, "files": [receipt["id"]]}},
            csrf=session["csrfToken"],
            status=201,
        )
        writes.append({"id": row["id"], "file": receipt["id"]})
        record["writes"] = writes
        saved.write_text(json.dumps(record))
    for index, entry in enumerate(writes):
        name = f"{marker}-{index}"
        values = call("records/ContainerSave/" + entry["id"])["values"]
        assert values["name"] == name and values["files"] == [entry["file"]]
        assert call("attachments/" + entry["file"], binary=True) == name.encode()


def cli_result(exit_code: int = 0) -> dict:
    frames = [json.loads(line) for line in sys.stdin]
    results = [frame for frame in frames if frame["type"] == "result"]
    assert len(results) == 1 and frames[-1] == results[0], "expected one terminal CLI result"
    result = results[0]
    assert result["exitCode"] == exit_code, (result["exitCode"], exit_code)
    return result


def check_cache() -> None:
    data = cli_result()["data"]
    for field in ("sessions", "preferences", "catalogs"):
        assert type(data[field]) is int and data[field] >= 0, field
    assert data["sessions"] > 0, "the running browser session was never cleared"
    assert data["catalogs"] > 0, "the compiled catalog was never cleared"
    print(f"Removed {data['sessions']} session, {data['preferences']} preference and {data['catalogs']} catalog cache entries.")


def check_storage() -> None:
    # A successful CLI call can report an unreachable or degraded connection.
    items = cli_result()["data"]["purposes"]
    assert {item["purpose"] for item in items} == {"files", "backups", "logs"}
    for item in items:
        primary = item["primary"]
        assert primary["type"] == "local" and primary["reachable"] and primary["health"] == "healthy", item["purpose"]
    print("All local storage assignments are healthy.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status", help="Read application state from CLI NDJSON")
    commands.add_parser("paused", help="Verify a rejected command during maintenance")
    commands.add_parser("cache", help="Verify cache clearing counts")
    commands.add_parser("storage", help="Verify storage status from CLI NDJSON on stdin")
    ports = commands.add_parser("port", help="Find a free loopback port or check an explicit port")
    ports.add_argument("requested", nargs="?", default="")
    probe = commands.add_parser("setup", aliases=["restart", "write", "settings", "trial", "recovery",
                                                 "legacy-reminder", "extend-reminder", "check-reminder"],
                                help="Check login, persistence, settings or a recovery")
    probe.add_argument("address", help="127.0.0.1:PORT")
    probe.add_argument("temporary", type=Path, help="Private directory shared by both checks")
    probe.add_argument("marker", help="Unique value for the ContainerSave record")
    probe.add_argument("host", help="HTTP Host from the trusted origin, including any public port")
    args = parser.parse_args()
    if args.command == "port":
        print(select_port(args.requested))
    elif args.command == "status":
        print(cli_result()["data"]["applicationState"])
    elif args.command == "paused":
        assert cli_result(1)["error"]["code"] == "APPLICATION_PAUSED"
    elif args.command == "cache":
        check_cache()
    elif args.command == "storage":
        check_storage()
    else:
        with ExitStack() as processes:
            handlers = [recovery_handler(processes)] if args.command == "recovery" else []
            check_browser(args.command, args.address, args.temporary, args.marker, args.host, *handlers)


if __name__ == "__main__":
    main()
