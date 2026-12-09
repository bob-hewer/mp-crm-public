"""Manage disposable, locally built MP CRM test installations."""

import argparse
import errno
import fcntl
import hashlib
import json
import os
import re
import secrets
import shlex
import shutil
import socket
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener


ROOT = Path(__file__).resolve().parents[2]
STATE = Path.home() / ".local/state/mp-crm/test-stands"
LABEL = "io.mp-crm.test-stand"
PROJECT_LABEL = "com.docker.compose.project"
IDENTIFIER = re.compile(r"[0-9a-f]{16}")
RUNTIME = ("app", "worker")
APPLICATION = (*RUNTIME, "install", "web")
SERVICES = {*APPLICATION, "db", "redis"}
ADMIN_EMAIL = "admin@admin.com"


def project_name(identifier):
    if not IDENTIFIER.fullmatch(identifier):
        raise ValueError("Invalid test stand identifier")
    return f"mp-crm-test-{identifier}"


def image_name(identifier):
    return f"{project_name(identifier)}:local"


def isolated_environment(environment):
    prefixes = (
        "MP_CRM_", "BOOTSTRAP_ADMIN_", "POSTGRES_",
        "COMPOSE_", "WEB_", "DB_", "REDIS_", "S3_", "PG",
    )
    excluded = {"API_PORT", "BUILDX_BUILDER", "BUILDKIT_HOST"}
    return {
        key: value
        for key, value in environment.items()
        if not key.startswith(prefixes) and key not in excluded
    }


class Docker:
    def __init__(self):
        environment = isolated_environment(os.environ)
        endpoint = environment.get("DOCKER_HOST")
        if not endpoint or environment.get("DOCKER_CONTEXT"):
            endpoint = subprocess.check_output(
                [
                    "docker", "context", "inspect", "--format",
                    '{{(index .Endpoints "docker").Host}}',
                ],
                env=environment,
                text=True,
            ).strip()

        if not endpoint.startswith("unix://"):
            raise ValueError("A local Linux Docker Engine is required")

        for key in ("DOCKER_CONTEXT", "DOCKER_HOST"):
            environment.pop(key, None)

        self.environment = environment
        self.command = ["docker", "--host", endpoint]

        engine, platform = self.output(
            "info", "--format", "{{.ID}}|{{.OSType}}"
        ).split("|")

        if not engine or platform != "linux":
            raise ValueError("Cannot identify a local Linux Docker Engine")

        self.engine = engine

    def output(self, *args):
        return subprocess.check_output(
            [*self.command, *args],
            env=self.environment,
            text=True,
        ).strip()

    def run(self, *args):
        subprocess.run(
            [*self.command, *args],
            env=self.environment,
            check=True,
        )


def private_directory(path):
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    if (
        path.is_symlink()
        or not path.is_dir()
        or path.stat().st_uid != os.getuid()
        or path.stat().st_mode & 0o077
    ):
        raise ValueError(f"Unsafe state directory: {path}")
    return path


def registry(docker):
    private_directory(STATE)
    engine_key = hashlib.sha256(docker.engine.encode()).hexdigest()[:24]
    return private_directory(STATE / engine_key)


def free_port(requested=None):
    if requested is not None and not 1024 <= requested <= 65535:
        raise ValueError("Choose a port between 1024 and 65535")

    ports = (requested,) if requested is not None else range(3300, 65536, 100)
    for port in ports:
        with socket.socket() as reservation:
            try:
                reservation.bind(("127.0.0.1", port))
            except OSError as error:
                if requested is not None or error.errno != errno.EADDRINUSE:
                    raise
            else:
                return port
    raise ValueError("No free test stand port")


def settings(identifier, port):
    project = project_name(identifier)
    return {
        "COMPOSE_PROJECT_NAME": project,
        "MP_CRM_IMAGE": project,
        "MP_CRM_IMAGE_TAG": "local",
        "MP_CRM_ENV": "development",
        "WEB_HOST": "127.0.0.1",
        "WEB_PORT": str(port),
        "MP_CRM_WEB_ADDRESS": "http://:3200",
        "MP_CRM_URL": f"http://127.0.0.1:{port}",
        "MP_CRM_AUTH_COOKIE_NAME": f"mp_crm_test_{identifier}",
        "DB_NAME": "mp_crm_test",
        "DB_USER": "mp_crm",
        "DB_PASSWORD": secrets.token_hex(24),
        "DB_HOST": "db",
        "DB_PORT": "5432",
        "REDIS_HOST": "redis",
        "REDIS_PORT": "6379",
        "REDIS_PASSWORD": secrets.token_hex(24),
        "MP_CRM_CACHE_NAMESPACE": project,
    }


def compose_args(directory, identifier, labeled=False):
    args = [
        "compose",
        "--project-directory", str(directory),
        "--project-name", project_name(identifier),
        "--env-file", str(directory / ".env"),
        "-f", str(directory / "compose.yaml"),
        "--profile", "cache",
    ]
    if labeled:
        args.extend(("-f", str(directory / "ownership.json")))
    return args


def validate_configuration(config, identifier, port, directory):
    project = project_name(identifier)
    services = config["services"]

    if config["name"] != project or set(services) != SERVICES:
        raise ValueError("Unexpected test stand topology")

    for section in ("volumes", "networks"):
        for key, resource in config[section].items():
            if (
                resource.get("external")
                or resource.get("name") != f"{project}_{key}"
                or resource.get("driver_opts")
            ):
                raise ValueError(f"Non-isolated {section} resource: {key}")

    for name, service in services.items():
        forbidden = (
            "container_name", "network_mode", "privileged", "pid",
            "ipc", "volumes_from", "devices", "build", "env_file",
            "secrets", "userns_mode",
        )
        if any(service.get(key) for key in forbidden):
            raise ValueError(f"Unexpected service configuration: {name}")
        if name == "install":
            if (
                service.get("user") != "0:0"
                or service.get("entrypoint") != ["/opt/mp-crm/prepare-install"]
                or service.get("cap_drop") != ["ALL"]
                or set(service.get("cap_add", ())) != {
                    "CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID",
                }
            ):
                raise ValueError("Unexpected install privilege setup")
        elif service.get("cap_add") or service.get("user") == "0:0":
            raise ValueError(f"Unexpected service privileges: {name}")
        configs = service.get("configs", [])
        if name == "db":
            if len(configs) != 1 or configs[0].get("source") != "initialize-crm-database":
                raise ValueError("Missing dedicated database initialization config")
        elif configs:
            raise ValueError(f"Unexpected configuration mount in {name}")

        for mount in service.get("volumes", []):
            if name == "install" and mount.get("target") == "/data/deploy":
                if (
                    mount["type"] != "bind"
                    or Path(mount["source"]).resolve() != directory / "deploy"
                    or mount.get("read_only")
                ):
                    raise ValueError("Deployment directory must be private to this stand")
            elif mount["type"] != "volume" or mount.get("source") not in config["volumes"]:
                raise ValueError(f"Non-isolated mount in {name}")

        if name != "web" and service.get("ports"):
            raise ValueError(f"Unexpected published port in {name}")

    ports = services["web"]["ports"]
    if (
        len(ports) != 1
        or ports[0].get("host_ip") != "127.0.0.1"
        or str(ports[0].get("published")) != str(port)
        or ports[0].get("target") != 3200
    ):
        raise ValueError("The test stand must publish only its loopback web port")

    for name in APPLICATION:
        if services[name]["image"] != image_name(identifier):
            raise ValueError(f"Unexpected application image in {name}")

    for name in (*RUNTIME, "install"):
        environment = services[name]["environment"]
        if (
            environment.get("MP_CRM_DATABASE_HOST") != "db"
            or environment.get("MP_CRM_ENV") != "development"
            or environment.get("MP_CRM_S3_BUCKET")
            or environment.get("MP_CRM_S3_ENDPOINT")
        ):
            raise ValueError(f"Non-isolated dependencies in {name}")

    for name in (*RUNTIME, "install"):
        cache = services[name]["environment"]
        if cache["MP_CRM_CACHE_REDIS_URL"] or cache["MP_CRM_CACHE_REDIS_HOST"] != "redis":
            raise ValueError(f"External cache in {name}")


def prepare(docker, directory, identifier, port):
    values = settings(identifier, port)
    fd = os.open(
        directory / ".env",
        os.O_WRONLY | os.O_CREAT | os.O_EXCL,
        0o600,
    )
    with os.fdopen(fd, "w") as out:
        out.writelines(f"{key}={value}\n" for key, value in values.items())

    # Keep the exact Compose configuration used at creation time.
    shutil.copyfile(ROOT / "compose.yaml", directory / "compose.yaml")

    config = json.loads(docker.output(
        *compose_args(directory, identifier),
        "config", "--format", "json",
    ))
    validate_configuration(config, identifier, port, directory)

    ownership = {
        section: {
            name: {"labels": {LABEL: identifier}}
            for name in config[section]
        }
        for section in ("services", "volumes", "networks")
    }
    (directory / "ownership.json").write_text(json.dumps(ownership, indent=2))

    config = json.loads(docker.output(
        *compose_args(directory, identifier, labeled=True),
        "config", "--format", "json",
    ))
    validate_configuration(config, identifier, port, directory)

    for section in ("services", "volumes", "networks"):
        for resource in config[section].values():
            if resource.get("labels", {}).get(LABEL) != identifier:
                raise ValueError("Missing ownership label in Compose configuration")

    return values, config


def project_resources(docker, kind, identifier):
    args = ["-q", "--filter", f"label={PROJECT_LABEL}={project_name(identifier)}"]
    if kind == "container":
        args.append("--all")
    return docker.output(kind, "ls", *args).splitlines()


def image_exists(docker, identifier):
    tag = image_name(identifier)
    return tag in docker.output(
        "image", "ls", "--filter", f"reference={tag}",
        "--format", "{{.Repository}}:{{.Tag}}",
    ).splitlines()


def ensure_unused(docker, identifier, config):
    for kind in ("container", "volume", "network"):
        if project_resources(docker, kind, identifier):
            raise ValueError("Docker project is already occupied")

    for kind in ("volume", "network"):
        existing = set(docker.output(
            kind, "ls", "--format", "{{.Name}}"
        ).splitlines())
        expected = {
            resource["name"] for resource in config[kind + "s"].values()
        }
        if existing & expected:
            raise ValueError(f"Reserved {kind} name is already occupied")

    if image_exists(docker, identifier):
        raise ValueError("Test image tag is already occupied")


def git(*args):
    return subprocess.check_output(
        ["git", "-C", str(ROOT), *args], text=True
    ).strip()


def start(docker, state, requested_port):
    identifier = secrets.token_hex(8)
    port = free_port(requested_port)
    directory = state / identifier
    directory.mkdir(mode=0o700)

    metadata = {
        "id": identifier,
        "engine": docker.engine,
        "checkout": str(ROOT),
        "branch": git("branch", "--show-current") or "(detached)",
        "commit": git("rev-parse", "--short", "HEAD"),
        "dirty": bool(git("status", "--porcelain")),
        "created": datetime.now(timezone.utc).isoformat(),
        "port": port,
    }
    (directory / "stand.json").write_text(json.dumps(metadata, indent=2))

    print(f"Creating stand: {identifier}", flush=True)

    try:
        values, config = prepare(docker, directory, identifier, port)
        ensure_unused(docker, identifier, config)

        docker.run(
            "build",
            "--target", "production",
            "--label", f"{LABEL}={identifier}",
            "--tag", image_name(identifier),
            "--file", str(ROOT / "Dockerfile"),
            str(ROOT),
        )

        docker.run(
            *compose_args(directory, identifier, labeled=True),
            "up", "-d", "--wait", "--wait-timeout", "240",
        )

        origin = values["MP_CRM_URL"]
        opener = build_opener(ProxyHandler({}))
        for endpoint in ("/__client_health", "/api/health/ready"):
            with opener.open(origin + endpoint, timeout=10) as response:
                if response.status != 200:
                    raise ValueError(f"Health check failed: {endpoint}")
        password = secrets.token_urlsafe(24)
        request = Request(
            origin + "/api/auth/setup",
            data=json.dumps({
                "email": ADMIN_EMAIL,
                "displayName": "Test Administrator",
                "password": password,
            }).encode(),
            headers={"Content-Type": "application/json", "Origin": origin},
        )
        with opener.open(request, timeout=10) as response:
            if response.status != 204:
                raise ValueError("Failed to create the test administrator")
        fd = os.open(directory / "administrator-password", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as output:
            output.write(password + "\n")

    except BaseException:
        print(
            f"Stand was not completed. Remove it with test-down.sh {identifier}",
            file=sys.stderr,
        )
        raise

    print("\nTest stand is ready.")
    print(f"ID:       {identifier}")
    print(f"Project:  {project_name(identifier)}")
    print(f"Branch:   {metadata['branch']}")
    print(f"Commit:   {metadata['commit']}")
    print(f"URL:      {origin}")
    print(f"Login:    {ADMIN_EMAIL}")
    password_path = shlex.quote(str(directory / "administrator-password"))
    print("Read the administrator password locally:")
    print(f"  cat -- {password_path}")
    print(f"State:    {directory}")
    print(f"Remove:   bash scripts/dev/test-down.sh {identifier}")


def load_stand(docker, state, identifier):
    project_name(identifier)
    directory = state / identifier
    if not directory.is_dir() or directory.is_symlink():
        raise ValueError(f"Unknown test stand: {identifier}")

    private_directory(directory)
    metadata = json.loads((directory / "stand.json").read_text())

    if metadata["id"] != identifier or metadata["engine"] != docker.engine:
        raise ValueError(f"Invalid test stand ownership: {identifier}")

    return metadata


def owned_resources(docker, kind, identifier):
    resources = project_resources(docker, kind, identifier)
    if not resources:
        return []

    inspected = json.loads(docker.output(kind, "inspect", *resources))
    for item in inspected:
        labels = (
            item["Config"].get("Labels")
            if kind == "container"
            else item.get("Labels")
        ) or {}

        if (
            labels.get(LABEL) != identifier
            or labels.get(PROJECT_LABEL) != project_name(identifier)
        ):
            raise ValueError(
                f"Foreign {kind} detected in {project_name(identifier)}; "
                "refusing to delete the project"
            )

    return resources


def destroy(docker, state, identifier):
    load_stand(docker, state, identifier)

    # Check every resource before performing any destructive operation.
    resources = {
        kind: owned_resources(docker, kind, identifier)
        for kind in ("container", "volume", "network")
    }
    tag = image_name(identifier)
    has_image = image_exists(docker, identifier)

    if has_image:
        image, = json.loads(docker.output("image", "inspect", tag))
        labels = image["Config"].get("Labels") or {}
        if labels.get(LABEL) != identifier:
            raise ValueError("Foreign application image; refusing deletion")

    if resources["container"]:
        docker.run(
            "container", "rm", "--force", "--volumes",
            *resources["container"],
        )
    if resources["network"]:
        docker.run("network", "rm", *resources["network"])
    if resources["volume"]:
        docker.run("volume", "rm", *resources["volume"])
    if has_image:
        docker.run("image", "rm", tag)

    for kind in ("container", "volume", "network"):
        if project_resources(docker, kind, identifier):
            raise ValueError(f"Remaining {kind} resources; state retained")

    if image_exists(docker, identifier):
        raise ValueError("Remaining application image; state retained")

    shutil.rmtree(state / identifier)
    print(f"Destroyed: {identifier}")


def registered_stands(docker, state):
    stands = [
        load_stand(docker, state, directory.name)
        for directory in state.iterdir()
        if IDENTIFIER.fullmatch(directory.name)
    ]
    return sorted(stands, key=lambda item: item["created"])


def show_stands(docker, stands):
    for number, item in enumerate(stands, 1):
        identifier = item["id"]
        running = docker.output(
            "container", "ls", "-q",
            "--filter", f"label={LABEL}={identifier}",
        ).splitlines()

        status = "running" if running else "stopped/incomplete"
        dirty = "*" if item["dirty"] else ""

        print(
            f"{number}. {identifier}  {item['branch']} "
            f"({item['commit']}{dirty})  {status}\n"
            f"   http://127.0.0.1:{item['port']}\n"
            f"   {item['checkout']}"
        )


def down(docker, state, args):
    if args.identifier:
        destroy(docker, state, args.identifier)
        return

    stands = registered_stands(docker, state)
    if not stands:
        print("No registered test stands on this Docker Engine.")
        return

    if args.list:
        show_stands(docker, stands)
        return

    if args.all:
        selected = stands
    else:
        show_stands(docker, stands)
        if not sys.stdin.isatty():
            raise ValueError("Use an identifier or --all in non-interactive mode")

        choice = input("Select stand number, 'all', or Enter to cancel: ").strip()
        if not choice:
            return

        if choice.lower() == "all":
            selected = stands
        elif choice.isdigit() and 1 <= int(choice) <= len(stands):
            selected = [stands[int(choice) - 1]]
        else:
            raise ValueError("Invalid selection")

    failed = False
    for item in selected:
        try:
            destroy(docker, state, item["id"])
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            print(f"{item['id']}: {error}", file=sys.stderr)
            failed = True

    if failed:
        raise ValueError("Some stands could not be removed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    up = commands.add_parser("up")
    up.add_argument("--port", type=int)

    remove = commands.add_parser("down")
    selection = remove.add_mutually_exclusive_group()
    selection.add_argument("--list", action="store_true")
    selection.add_argument("--all", action="store_true")
    selection.add_argument("identifier", nargs="?")

    args = parser.parse_args()
    os.umask(0o077)

    try:
        docker = Docker()
        state = registry(docker)

        # Serialize creation and deletion across local Git worktrees.
        fd = os.open(
            state / ".lock",
            os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,
            0o600,
        )
        with os.fdopen(fd, "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)

            if args.command == "up":
                start(docker, state, args.port)
            else:
                down(docker, state, args)

    except KeyboardInterrupt:
        return 130
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
