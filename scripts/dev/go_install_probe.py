"""Loopback probes for an isolated Go installation and its same-version restart."""

import argparse
import errno
import json
import socket
import sys
from http.cookiejar import MozillaCookieJar
from pathlib import Path
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener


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


def check_browser(stage: str, address: str, temporary: Path, marker: str, host: str) -> None:
    # Production tests connect directly. Development tests send the configured
    # virtual host through Caddy. Neither should use a workstation proxy.
    ip, _, port = address.partition(":")
    if ip != "127.0.0.1" or not port.isdigit() or not 1 <= int(port) <= 65535:
        raise SystemExit("Expected a loopback listener at 127.0.0.1:PORT")
    jar = MozillaCookieJar(str(temporary / "browser.cookies"))
    client = build_opener(ProxyHandler({}), HTTPCookieProcessor(jar))
    saved = temporary / "browser-record.json"

    def call(path, *, method="GET", body=None, csrf=None, status=200):
        headers = {"Host": host, "Origin": f"http://{host}"}
        if csrf:
            headers["X-CSRF-Token"] = csrf
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        req = Request(f"http://{address}/api/web/{path}", data=data, headers=headers, method=method)
        with client.open(req, timeout=15) as response:
            assert response.status == status, (method, path, response.status)
            raw = response.read()
            return json.loads(raw) if raw else None

    if stage == "setup":
        assert call("iam/auth") == {"state": "setup_required"}
        assert call("iam/register") == {"firstAdminAvailable": True}
        account = {"login": "admin@admin.com", "password": "admin-test-1234"}
        call("iam/register", method="POST", body=account, status=201)
        assert call("iam/auth") == {"state": "login_required"}
        token = call("iam/login/challenge", method="POST")["csrfToken"]
        token = call("iam/login", method="POST", body=account, csrf=token)["csrfToken"]
        row = call(
            "records/ContainerSave",
            method="POST",
            body={"values": {"name": marker}},
            csrf=token,
            status=201,
        )
        saved.write_text(json.dumps({"id": row["id"], "subject": call("iam/auth")["subjectId"]}))
        jar.save(ignore_discard=True)
    else:
        jar.load(ignore_discard=True)

    record = json.loads(saved.read_text())
    session = call("iam/auth")
    assert session["state"] == "authenticated" and session["subjectId"] == record["subject"]
    assert call("iam/register") == {"firstAdminAvailable": False}
    assert call("admin/metadata")["revision"]
    assert call("records/ContainerSave/" + record["id"])["values"]["name"] == marker


def check_storage() -> None:
    # A successful CLI call can report an unreachable or degraded connection.
    result = [json.loads(line) for line in sys.stdin][-1]
    assert result["type"] == "result" and result["exitCode"] == 0
    items = result["data"]["purposes"]
    assert {item["purpose"] for item in items} == {"files", "backups", "logs"}
    for item in items:
        primary = item["primary"]
        assert primary["type"] == "local" and primary["reachable"] and primary["health"] == "healthy", item["purpose"]
    print("All local storage assignments are healthy.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("storage", help="Verify storage status from CLI NDJSON on stdin")
    ports = commands.add_parser("port", help="Find a free loopback port or check an explicit port")
    ports.add_argument("requested", nargs="?", default="")
    probe = commands.add_parser("setup", aliases=["restart"], help="Check first login or persistence")
    probe.add_argument("address", help="127.0.0.1:PORT")
    probe.add_argument("temporary", type=Path, help="Private directory shared by both checks")
    probe.add_argument("marker", help="Unique value for the ContainerSave record")
    probe.add_argument("host", help="HTTP Host from the trusted origin, including any public port")
    args = parser.parse_args()
    if args.command == "port":
        print(select_port(args.requested))
    elif args.command == "storage":
        check_storage()
    else:
        check_browser(args.command, args.address, args.temporary, args.marker, args.host)


if __name__ == "__main__":
    main()
