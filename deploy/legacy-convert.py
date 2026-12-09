#!/usr/bin/env python3
"""Move a running alpha.1/alpha.2 installation to the maintained Compose files."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit


WRITERS = ("web", "app", "worker", "publisher", "restore", "install", "vite")
LEGACY_VERSIONS = {"0.1.0-alpha.1", "0.1.0-alpha.2"}
OVERLAYS = {
    "--development": "compose.development.yaml",
    "--external-postgres": "compose.external-postgres.yaml",
    "--external-proxy-network": "compose.external-proxy.yaml",
    "--external-data-network": "compose.external-data.yaml",
    "--https": "compose.https.yaml",
    "--publish-postgres": "compose.database-port.yaml",
}


def docker(arguments, *, cwd, data=None, capture=False, environment=None):
    child_env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(
            (
                "COMPOSE_",
                "MP_CRM_",
                "DB_",
                "REDIS_",
                "S3_",
                "POSTGRES_",
                "BOOTSTRAP_ADMIN_",
                "WEB_",
            )
        )
    }
    child_env.update(environment or {})
    return subprocess.run(
        ["docker", *arguments],
        cwd=cwd,
        input=data,
        text=True,
        check=True,
        capture_output=capture,
        env=child_env,
    ).stdout


def compose(directory):
    settings = dotenv(directory)
    command = [
        "compose",
        "--project-directory",
        str(directory),
        "--env-file",
        str(directory / ".env"),
    ]
    profiles = []
    options = directory / ".crm-options"
    if options.is_file():
        command.extend(("-f", str(directory / "compose.yaml")))
        for option in options.read_text().splitlines():
            if option in OVERLAYS:
                command.extend(("-f", str(directory / OVERLAYS[option])))
            elif option == "--cache":
                profiles.append("cache")
            elif option:
                raise ValueError(f"Unrecognized saved Compose option: {option}")
    else:
        paths = settings.get("COMPOSE_FILE") or "compose.yaml"
        for path in paths.split(":"):
            command.extend(("-f", str(directory / path)))
    # Explicit profile flags override .env profiles. Materialize the selected
    # profiles so effective_config can add tools without hiding Redis.
    if not profiles:
        profiles = settings.get("COMPOSE_PROFILES", "").split(",")
    for profile in profiles:
        if profile := profile.strip():
            command.extend(("--profile", profile))
    return command


def effective_config(command, directory):
    return json.loads(
        docker(
            [*command, "--profile", "tools", "config", "--format", "json"],
            cwd=directory,
            capture=True,
        )
    )


def dotenv(directory):
    content = (directory / ".env").read_text()
    variables = re.findall(r"(?m)^\s*([A-Za-z_][A-Za-z_0-9]*)\s*=", content)
    if "COMPOSE_ENV_FILES" in variables:
        raise ValueError("Put the selected settings in the target .env")
    model = json.dumps(
        {
            "services": {
                "dotenv": {
                    "image": "alpine",
                    "environment": {key: "${" + key + "}" for key in variables},
                }
            }
        }
    )
    values = docker(
        [
            "compose",
            "--project-directory",
            str(directory),
            "--env-file",
            str(directory / ".env"),
            "-f",
            "-",
            "config",
            "--format",
            "json",
        ],
        data=model,
        cwd=directory,
        capture=True,
    )
    # Compose's rendered model escapes dollar signs for reuse as input.
    rendered = json.loads(values)["services"]["dotenv"].get("environment", {})
    return {key: value.replace("$$", "$") for key, value in rendered.items()}


def write_private(path, data):
    descriptor, temporary = tempfile.mkstemp(prefix=".legacy-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(temporary).unlink(missing_ok=True)


def render_env(values):
    # Compose expands dollar signs in double-quoted dotenv values.
    if any("\n" in value or "\r" in value for value in values.values()):
        raise ValueError("Multiline settings require manual legacy conversion")

    def line(key, value):
        escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("$", "$$")
        return f'{key}="{escaped}"\n'

    return "".join(line(key, value) for key, value in values.items())


def role_mapping(services):
    runtime = services["app"]["environment"]["MP_CRM_DATABASE_USER"]
    publisher = services["publisher"]["environment"]["MP_CRM_DATABASE_USER"]
    if len(publisher) + len("_restore") > 63:
        digest = hashlib.sha256(publisher.encode()).hexdigest()[:12]
        restorer = f"{publisher[:42]}_{digest}_restore"
    else:
        restorer = f"{publisher}_restore"
    if (
        services.get("restore", {})
        .get("environment", {})
        .get("MP_CRM_PUBLISHER_DATABASE_USER")
        != publisher
    ):
        raise ValueError(
            "The live configuration must identify the publisher used by legacy restore"
        )
    return {
        "legacy_runtime": runtime,
        "legacy_publisher": publisher,
        "legacy_restore": restorer,
    }


def volumes(config):
    services = config["services"]
    result = {}
    for service, targets in (
        ("app", {"/data/configuration", "/data/files"}),
        ("web", {"/data/caddy"}),
        ("db", {"/var/lib/postgresql"}),
    ):
        if service not in services:
            continue
        for mount in services[service].get("volumes", []):
            if mount["target"] in targets:
                if mount["type"] != "volume":
                    raise ValueError(
                        "Custom storage mounts require a separate conversion"
                    )
                result[mount["target"]] = config["volumes"][mount["source"]]["name"]
        if not targets <= result.keys():
            raise ValueError("The expected persistent storage mounts are missing")
    return result


def inspect_project(command, directory, source):
    identifiers = docker([*command, "ps", "-aq"], cwd=directory, capture=True).split()
    if not identifiers:
        raise ValueError(
            "The existing alpha Compose project must be running to identify it"
        )
    containers = json.loads(
        docker(["inspect", *identifiers], cwd=directory, capture=True)
    )
    expected_labels = {
        "com.docker.compose.project": source["name"],
        "com.docker.compose.project.working_dir": str(directory),
    }
    original_volumes = volumes(source)
    has_application = False
    for container in containers:
        labels = container["Config"]["Labels"]
        if any(labels.get(key) != value for key, value in expected_labels.items()):
            raise ValueError(
                "A container belongs to a different Compose project directory"
            )
        service = labels.get("com.docker.compose.service")
        if service not in source["services"]:
            raise ValueError("The legacy project has an unrecognized service")
        has_application = has_application or service == "app"
        for mount in container["Mounts"]:
            destination = mount["Destination"]
            if (
                destination in original_volumes
                and mount.get("Name") != original_volumes[destination]
            ):
                raise ValueError(
                    f"The live storage mount differs from Compose for legacy {service}"
                )
        if service in WRITERS:
            env = dict(item.split("=", 1) for item in container["Config"]["Env"])
            expected = source["services"][service].get("environment", {})
            compared = (
                "MP_CRM_DATABASE_HOST",
                "MP_CRM_DATABASE_PORT",
                "MP_CRM_DATABASE_NAME",
                "MP_CRM_DATABASE_USER",
                "MP_CRM_DATABASE_PASSWORD",
                "MP_CRM_CACHE_NAMESPACE",
                "MP_CRM_RESTORE_KEY_FILE",
                "MP_CRM_AUTH_WEB_ORIGIN",
                "MP_CRM_AUTH_COOKIE_NAME",
                "MP_CRM_S3_ENDPOINT",
                "MP_CRM_S3_BUCKET",
                "MP_CRM_S3_REGION",
                "MP_CRM_S3_ACCESS_KEY",
                "MP_CRM_S3_SECRET_KEY",
                "MP_CRM_S3_SESSION_TOKEN",
            )
            for key in compared:
                if key not in expected:
                    continue
                rendered = expected[key]
                if env.get(key) not in {rendered, rendered.replace("$$", "$")}:
                    raise ValueError(
                        f"The live configuration and dotenv disagree for legacy {service}"
                    )
                expected[key] = env[key]
            cache_url = env.get("MP_CRM_CACHE_REDIS_URL")
            expected_url = expected.get("MP_CRM_CACHE_REDIS_URL")
            if expected_url:
                if cache_url not in {expected_url, expected_url.replace("$$", "$")}:
                    raise ValueError(
                        f"The live Redis endpoint and dotenv disagree for legacy {service}"
                    )
                expected["MP_CRM_CACHE_REDIS_URL"] = cache_url
            if not expected_url and cache_url:
                host = urlsplit(cache_url).hostname
                if "redis" not in source["services"] or host not in {
                    "redis",
                    f"{source['name']}-internal-redis",
                }:
                    raise ValueError(
                        f"Unexpected implicit Redis endpoint for legacy {service}"
                    )
                expected["MP_CRM_CACHE_REDIS_URL"] = cache_url
    if not has_application:
        raise ValueError("Cannot verify the original app container and its settings")
    owner = source["services"]["db-tools"]["environment"]
    password = dotenv(directory).get("POSTGRES_PASSWORD")
    if not password or password not in {
        owner["PGPASSWORD"],
        owner["PGPASSWORD"].replace("$$", "$"),
    }:
        raise ValueError(
            "The legacy dotenv does not identify the active database owner password"
        )
    owner["PGPASSWORD"] = password


def psql(command, directory, statement, *, roles=None, capture=False):
    client = [
        *command,
        "run",
        "--rm",
        "--no-deps",
        "-T",
        "db-tools",
        "psql",
        "-X",
        "-w",
        "-qAt",
        "-v",
        "ON_ERROR_STOP=1",
    ]
    for key, value in (roles or {}).items():
        client.extend(("-v", f"{key}={value}"))
    return docker([*client, "-f", "-"], cwd=directory, data=statement, capture=capture)


def installed_version(command, directory):
    return psql(
        command,
        directory,
        "SELECT version FROM public.mp_deployment_state WHERE singleton AND "
        "pg_has_role(current_user, (SELECT datdba FROM pg_database "
        "WHERE datname=current_database()), 'USAGE');\n",
        capture=True,
    ).strip()


def settings_for(source, services, target):
    db = services["db-tools"]["environment"]
    app = services["app"]["environment"]
    settings = dotenv(target)
    if (
        not settings.get("MP_CRM_IMAGE")
        or settings.get("MP_CRM_IMAGE_TAG") != "0.1.0-alpha.3"
    ):
        raise ValueError(
            "Select the maintained image with tag 0.1.0-alpha.3 in the target .env"
        )
    if settings.get("COMPOSE_PROJECT_NAME") not in (None, "", source["name"]):
        raise ValueError("Keep the existing Compose project name")
    settings.update(
        COMPOSE_PROJECT_NAME=source["name"],
        DB_HOST=db["PGHOST"],
        DB_PORT=db["PGPORT"],
        DB_NAME=db["PGDATABASE"],
        DB_USER=db["PGUSER"],
        DB_PASSWORD=db["PGPASSWORD"],
        MP_CRM_DATABASE_SSLMODE=db.get("PGSSLMODE", "prefer"),
        MP_CRM_DATABASE_SSLROOTCERT=db.get("PGSSLROOTCERT", ""),
    )
    for key in ("MP_CRM_AUTH_COOKIE_NAME", "MP_CRM_S3_SESSION_TOKEN"):
        if key in app:
            settings[key] = app[key]
    settings.setdefault("MP_CRM_URL", app["MP_CRM_AUTH_WEB_ORIGIN"])
    if not settings["MP_CRM_URL"]:
        settings["MP_CRM_URL"] = app["MP_CRM_AUTH_WEB_ORIGIN"]
    for key in (
        "S3_ENDPOINT",
        "S3_BUCKET",
        "S3_REGION",
        "S3_ACCESS_KEY",
        "S3_SECRET_KEY",
    ):
        settings[key] = app.get("MP_CRM_" + key, "")
    old_redis = app.get("MP_CRM_CACHE_REDIS_URL")
    if old_redis and not (
        settings.get("REDIS_HOST") or settings.get("MP_CRM_CACHE_REDIS_URL")
    ):
        settings["MP_CRM_CACHE_REDIS_URL"] = old_redis
        if "redis" in services and urlsplit(old_redis).hostname in {
            "redis",
            f"{source['name']}-internal-redis",
        }:
            profiles = settings.get("COMPOSE_PROFILES", "")
            settings["COMPOSE_PROFILES"] = ",".join(
                dict.fromkeys(filter(None, (*profiles.split(","), "cache")))
            )
    return settings


def clear_legacy_cache(command, directory, services, project, image):
    app = services["app"]["environment"]
    url = app.get("MP_CRM_CACHE_REDIS_URL")
    if not url:
        return
    endpoint = urlsplit(url)
    redis = services.get("redis", {})
    bundled = (
        bool(redis)
        and endpoint.hostname in {"redis", f"{project}-internal-redis"}
        and (endpoint.port or 6379)
        == int(redis.get("environment", {}).get("REDIS_PORT", 6379))
        and set(redis.get("networks", {"default"})) == {"default"}
    )
    # A one-shot process on the original project network keeps the old
    # service discovery and TLS settings. The Redis credential enters on stdin.
    with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as override:
        json.dump({"services": {"app": {"image": image}}}, override)
        override.flush()
        docker(
            [
                *command,
                "-f",
                override.name,
                "run",
                "--rm",
                "--no-deps",
                "-T",
                "--entrypoint",
                "python",
                "app",
                "-c",
                "from mp_crm.bootstrap.deployment_redis import legacy_main; legacy_main()",
            ],
            cwd=directory,
            data=json.dumps(
                {
                    "url": url,
                    "namespace": app.get("MP_CRM_CACHE_NAMESPACE") or "default",
                    "bundled": bundled,
                }
            ),
        )


def convert(directory, target, progress):
    old = compose(directory)
    if progress.is_file():
        saved = json.loads(progress.read_text())
        if saved["source"] != str(directory):
            raise ValueError("Resume with the same legacy installation directory")
    else:
        saved = {"source": str(directory), "stage": "identify"}

    def persist(stage):
        saved["stage"] = stage
        write_private(progress, json.dumps(saved) + "\n")

    if saved["stage"] in {"identify", "prepared"}:
        source = effective_config(old, directory)
        services = source["services"]
        inspect_project(old, directory, source)
        version = installed_version(old, directory)
        if version not in LEGACY_VERSIONS:
            raise ValueError(
                "Only a recognized alpha.1/alpha.2 installation can be converted"
            )
        roles = role_mapping(services)
        settings = settings_for(source, services, target)
        write_private(target / ".env", render_env(settings))
        new = [*compose(target), "--project-name", source["name"]]
        candidate = effective_config(new, target)
        if volumes(source) != volumes(candidate):
            raise ValueError(
                "The new Compose configuration must retain the existing PostgreSQL and data volumes"
            )
        image = candidate["services"]["install"]["image"]
        docker([*new, "pull"], cwd=target)
        saved["project"] = source["name"]
        saved["target_config"] = hashlib.sha256(
            json.dumps(candidate, sort_keys=True).encode()
        ).hexdigest()
        persist("prepared")
        print(
            f"Converting legacy roles for Compose project {source['name']}: {', '.join(roles.values())}",
            flush=True,
        )
        docker(
            [*old, "stop", *(service for service in WRITERS if service in services)],
            cwd=directory,
        )
        clear_legacy_cache(old, directory, services, source["name"], image)
        sql_path = Path(__file__).with_name("adopt-legacy-database.sql")
        psql(old, directory, sql_path.read_text(), roles=roles)
        persist("converted")
    if saved["stage"] in {"converted", "stopped"}:
        new = [*compose(target), "--project-name", saved["project"]]
        candidate = effective_config(new, target)
        if (
            hashlib.sha256(json.dumps(candidate, sort_keys=True).encode()).hexdigest()
            != saved["target_config"]
        ):
            raise ValueError(
                "The target Compose configuration changed during conversion"
            )
    if saved["stage"] == "converted":
        docker([*old, "down", "--remove-orphans"], cwd=directory)
        persist("stopped")
    if saved["stage"] == "stopped":
        docker(
            [*new, "up", "-d", "--wait", "--wait-timeout", "240"],
            cwd=target,
            environment={"MP_CRM_LEGACY_ADOPTION": "1"},
        )
        persist("completed")
    print(
        f"Legacy conversion complete for {saved['project']}. Use the maintained directory for Compose commands."
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("legacy_directory", type=Path)
    parser.add_argument("maintained_directory", type=Path)
    options = parser.parse_args()
    legacy = options.legacy_directory.resolve(strict=True)
    maintained = options.maintained_directory.resolve(strict=True)
    if legacy == maintained:
        parser.error(
            "Use a separate directory for the maintained Compose definition and .env"
        )
    os.umask(0o077)
    state = maintained / ".runtime"
    state.mkdir(mode=0o700, exist_ok=True)
    if state.is_symlink() or state.stat().st_mode & 0o077:
        parser.error("The conversion state requires a private .runtime directory")
    with (state / "legacy-conversion.lock").open("a") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        convert(legacy, maintained, state / "legacy-conversion.json")


if __name__ == "__main__":
    try:
        main()
    except (OSError, KeyError, ValueError, subprocess.CalledProcessError) as error:
        # Compose configuration and inspected containers can contain secrets.
        # Never include captured subprocess stdout/stderr in a failure message.
        if isinstance(error, subprocess.CalledProcessError):
            print(
                "A legacy conversion command failed. Inspect the selected project, then retry.",
                file=sys.stderr,
            )
        else:
            print(f"Legacy conversion could not continue: {error}", file=sys.stderr)
        raise SystemExit(1) from None
