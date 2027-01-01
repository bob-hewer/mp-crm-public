#!/usr/bin/env python3
"""Back up, verify and recover the Go Compose installation without file storage."""

import argparse
import base64
import hashlib
import io
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SERVICES = ("db", "redis", "server")
MOUNTS = {"db": "/var/lib/postgresql", "redis": "/data", "state": "/var/lib/mpcrm",
          "storage": "/var/lib/mpcrm/mpcrm/storage-data", "custom": "/data/mpcrm"}
DATA_DIRS = {"db": "postgres", "redis": "redis", "state": "state", "storage": "storage"}
CRM_ENV = set("""
    DB_HOST DB_PORT DB_USER DB_NAME DB_PASSWORD REDIS_HOST REDIS_PORT REDIS_PASSWORD
    HTTP_ENABLED HTTP_HOST HTTP_PORT HTTP_TRUSTED_ORIGIN HTTP_TRUSTED_PROXY MP_CRM_HOST
    STORAGE_DIR MAX_UPLOAD_SIZE_MIB MP_EXPRESSION_MAX_HOPS SESSION_TTL_MINUTES SESSION_IDLE_MINUTES
    MP_KANBAN_IN_COND MP_KANBAN_OUT_COND MP_KANBAN_IN_REQUIRED MP_KANBAN_OUT_REQUIRED MP_KANBAN_IN_AUTO MP_KANBAN_OUT_AUTO MP_KANBAN_TRANS
    SESSION_SLIDING_EXPIRATION LOGIN_ACCOUNT_ATTEMPTS LOGIN_IP_INITIAL_ATTEMPTS
    LOGIN_IP_AFTER_HOUR_ATTEMPTS LOGIN_IP_AFTER_DAY_ATTEMPTS
    WORKFLOW_HTTP_ORIGINS GOOGLE_OAUTH_CLIENT_ID GOOGLE_OAUTH_CLIENT_SECRET
    YANDEX_OAUTH_CLIENT_ID YANDEX_OAUTH_CLIENT_SECRET SSL_CERT_FILE SSL_CERT_DIR
""".split())
OAUTH_SECRETS = {"GOOGLE_OAUTH_CLIENT_SECRET", "YANDEX_OAUTH_CLIENT_SECRET"}
PRIVATE_ENV = OAUTH_SECRETS | {"DB_PASSWORD", "REDIS_PASSWORD"}
LEGACY_FORMAT = "mpcrm-go-compose-v1"
FORMAT = "mpcrm-go-compose-v2"
LABEL = "com.docker.compose."


class Error(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Error(message)


def reserve(directory):
    try:
        directory.mkdir(mode=0o700)
    except FileExistsError:
        raise Error("Choose a new directory. Existing paths are never used.") from None


def run(*command, env=None, stdin=None, stdout=subprocess.PIPE, input_data=None):
    # Compose diagnostics and Docker inspection replies may contain credentials.
    result = subprocess.run(command, env=env, stdin=stdin, stdout=stdout, stderr=subprocess.PIPE, input=input_data)
    require(result.returncode == 0, f"{Path(command[0]).name} {command[1]} failed (exit {result.returncode})")
    if result.stdout is not None:
        return result.stdout.decode().strip()


def docker(*args, **kwargs):
    return run("docker", *args, **kwargs)


def settings_for(env, development):
    for name in ("DB_USER", "DB_NAME", "DB_PASSWORD", "REDIS_PASSWORD"):
        require(env.get(name), f"Missing {name}")
    require(env.get("DB_HOST", "db") == "db" and env.get("REDIS_HOST", "redis") == "redis",
            "External databases are unsupported. Use dedicated Compose db and redis services.")
    require(not env.get("MPCRM_ENV_FILE") and not env.get("METADATA_DIR") and
            env.get("STORAGE_DIR", "") == ("/data/mpcrm/storage" if development else "") and
            env.get("XDG_STATE_HOME", "/var/lib/mpcrm") == "/var/lib/mpcrm",
            "Custom installation paths are unsupported.")
    return {key: value for key, value in env.items() if key in CRM_ENV}


def state_root(development):
    return "statehome/mpcrm/" if development else "mpcrm/"


def catalog_markers(development):
    return tuple(state_root(development) + "metadata/" + name for name in ("installed", "maintenance"))


def components(development, legacy=False):
    # Positive selection is important: preview storage lives alongside private state.
    prefix = state_root(development)
    state = tuple(prefix + name for name in ("sessions", "filestore", "webhooks"))
    state += (prefix + "metadata",) if legacy else catalog_markers(development)
    parts = {"db": (".",), "redis": (".",), "state": state}
    if development:
        parts["state"] += ("requested", "installed", "history", "serving")
    if legacy:
        if development:
            parts["custom"] = ("custom/metadata",)
        else:
            parts["state"] += ("mpcrm/custom/metadata",)
    return parts


def check_members(path, roots, *, accepted=None, markers=()):
    # Only plain, relative, unique names from the chosen subtrees reach tar.
    subtrees = set(roots) - set(markers)
    with tarfile.open(path, "r:") as archive:
        seen = set()
        for member in archive:
            name = member.name.removeprefix("./")
            require((member.isfile() or member.isdir()) and not member.issparse() and
                    (name == "." or all(p not in ("", ".", "..") for p in name.split("/"))) and
                    name not in seen and len(seen) < 2_000_000 and
                    (((name == accepted or name in markers) and member.isfile() and member.size > 0) or
                     any(root == "." or name == root or name.startswith(root + "/") for root in subtrees)),
                    f"Unexpected member in {path.name}")
            seen.add(name)
        require(seen, f"Empty archive {path.name}")
        require(accepted is None or accepted in seen, "Missing accepted installation settings")
        require(set(markers) <= seen, "Missing installation or maintenance marker")


def checksum(path):
    require(not path.is_symlink() and path.is_file(), f"Missing or invalid {path.name}")
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def separate_paths(directory, private):
    if private is not None:
        root, other = directory.resolve(), private.resolve()
        require(not root.is_relative_to(other) and not other.is_relative_to(root),
                "Choose a --secrets directory separate from the backup")


def read_private(private, name, digest):
    require(private is not None, "Supply the matching --secrets directory for this backup")
    path = private / name
    message = f"Missing, insecure or mismatched {name} in --secrets. Restore the original file."
    try:
        for parent in (private, path.parent):
            require(not parent.is_symlink() and parent.is_dir() and not parent.stat().st_mode & 0o077, message)
        require(not path.is_symlink() and path.is_file() and not path.stat().st_mode & 0o077 and
                path.stat().st_size <= 1024 * 1024, message)
        content = path.read_bytes()
    except OSError:
        raise Error(message) from None
    require(hashlib.sha256(content).hexdigest() == digest, message)
    return content


def seal(directory, config, private=None, encrypted=None):
    separate_paths(directory, private)
    settings = config["settings"]
    require(private or not any(settings.get(key) for key in OAUTH_SECRETS),
            "Supply a new --secrets directory for OAuth credentials")
    if encrypted:
        member = tarfile.TarInfo(state_root(config["development"]) + "settings/accepted")
        member.size, member.mode = len(encrypted), 0o600
        member.uid = member.gid = 10001
        with tarfile.open(directory / "state.tar", "a") as archive:
            archive.addfile(member, io.BytesIO(encrypted))
    if private:
        path = private / "environment.json"
        with path.open("x") as output:
            os.fchmod(output.fileno(), 0o600)
            json.dump({name: settings[name] for name in PRIVATE_ENV if name in settings}, output)
        config = {**config, "environmentSha256": checksum(path),
                  "settings": {name: value for name, value in settings.items() if name not in PRIVATE_ENV}}
    config = config.copy()
    legacy = config.pop("legacy", False)
    names = [name + ".tar" for name in components(config["development"], legacy)]
    data = {"format": LEGACY_FORMAT if legacy else FORMAT, "config": config,
            "sha256": {name: checksum(directory / name) for name in names}}
    manifest = directory / "manifest.json"
    manifest.write_text(json.dumps(data, sort_keys=True) + "\n")
    (directory / "manifest.sha256").write_text(checksum(manifest) + "\n")


def verify(directory, private=None):
    separate_paths(directory, private)
    manifest = directory / "manifest.json"
    signature = directory / "manifest.sha256"
    require(not signature.is_symlink() and signature.is_file() and signature.stat().st_size == 65 and
            checksum(manifest) == signature.read_text().strip() and manifest.stat().st_size <= 1024 * 1024,
            "Missing, oversized or corrupt manifest")
    data = json.loads(manifest.read_bytes())
    require(data["format"] in (FORMAT, LEGACY_FORMAT), "Unsupported backup format")
    cfg = data["config"]
    require("legacy" not in cfg, "Unexpected backup layout override")
    if data["format"] == LEGACY_FORMAT:
        cfg["legacy"] = True
    if "environmentSha256" in cfg:
        values = json.loads(read_private(private, "environment.json", cfg["environmentSha256"]))
        require(isinstance(values, dict) and values.keys() <= PRIVATE_ENV and
                not PRIVATE_ENV.intersection(cfg["settings"]), "Invalid private environment")
        cfg["settings"].update(values)
    else:
        require(not any(cfg["settings"].get(key) for key in OAUTH_SECRETS), "Missing private OAuth environment")
    accepted = None
    if "accepted" in cfg:
        require("environmentSha256" in cfg and isinstance(cfg["accepted"]["revision"], str) and
                cfg["accepted"]["revision"], "Invalid settings manifest")
        read_private(private, "settings-key/key", cfg["accepted"]["keySha256"])
        accepted = state_root(cfg["development"]) + "settings/accepted"
    require(type(cfg["development"]) is bool and type(cfg.get("bind", False)) is bool and
            not (cfg["development"] and cfg.get("bind")) and set(cfg["images"]) == set(SERVICES) and
            all(re.fullmatch("sha256:[0-9a-f]{64}", name) for name in cfg["images"].values()) and
            re.fullmatch("[0-9a-f]{64}", cfg["revision"]) and
            all(isinstance(value, str) for value in cfg["settings"].values()) and
            settings_for(cfg["settings"], cfg["development"]) == cfg["settings"], "Invalid installation manifest")
    parts = components(cfg["development"], cfg.get("legacy", False))
    expected = {key + ".tar" for key in parts}
    require(set(data["sha256"]) == expected and
            {item.name for item in directory.iterdir()} == expected | {"manifest.json", "manifest.sha256"},
            "Unexpected or missing backup component")
    for item, roots in parts.items():
        path = directory / (item + ".tar")
        require(checksum(path) == data["sha256"][path.name], f"Checksum mismatch for {path.name}")
        markers = catalog_markers(cfg["development"]) if item == "state" and data["format"] == FORMAT else ()
        check_members(path, roots, accepted=accepted if item == "state" else None, markers=markers)
    return cfg


def environment(container):
    # Compose can leave bare names for optional settings omitted by the host.
    return dict(item.split("=", 1) for item in container["Config"]["Env"] if "=" in item)


def service_ids(project):
    containers = {}
    for service in SERVICES:
        ids = docker("ps", "-aq", "--no-trunc", "--filter", f"label={LABEL}project={project}",
                     "--filter", f"label={LABEL}service={service}").splitlines()
        require(len(ids) == 1, f"Expected exactly one {service} container in {project}")
        containers[service] = ids[0]
    return containers


def check_volume(project, container, target, volume):
    mounts = [m for m in container["Mounts"] if m["Destination"] == target]
    require(len(mounts) == 1 and mounts[0]["Type"] == "volume" and
            mounts[0]["Name"] == project + "_" + volume, f"Expected dedicated Compose volume {volume}")
    info = json.loads(docker("volume", "inspect", mounts[0]["Name"]))[0]
    labels = info["Labels"] or {}
    require(info["Driver"] == "local" and not info["Options"] and labels.get(LABEL + "project") == project
            and labels.get(LABEL + "volume") == volume, f"Unrecognized owner of {volume}")
    users = docker("ps", "-q", "--no-trunc", "--filter", "volume=" + mounts[0]["Name"]).splitlines()
    require(users == [container["Id"]], f"Volume {volume} is in use by another container")


def check_mounts(service, mounts, *, bind=False):
    roots = ("state", "custom") if service == "server" else (service,)
    for name in roots:
        root = MOUNTS[name]
        require(not any(m["Destination"].startswith(root + "/") and
                        not (bind and name == "state" and m["Destination"] == MOUNTS["storage"])
                        for m in mounts),
                f"Nested mounts below {root} are unsupported")


def check_data_dirs(project, containers, directory):
    work = Path(containers["server"]["Config"]["Labels"][LABEL + "project.working_dir"])
    data = work / "data"
    require(work.is_absolute() and work.resolve(strict=True) == work and not data.is_symlink(),
            "Expected a local Compose working directory with its own data directory")
    require(not directory.resolve().is_relative_to(data), "Choose a backup directory outside the data directory")
    paths = {}
    for part, child in DATA_DIRS.items():
        service = part if part in SERVICES else "server"
        owner = containers[service]
        labels = owner["Config"]["Labels"]
        require(labels.get(LABEL + "project") == project and labels.get(LABEL + "service") == service and
                labels.get(LABEL + "project.working_dir") == str(work), "Inconsistent data directory owner")
        mounts = [m for m in owner["Mounts"] if m["Destination"] == MOUNTS[part]]
        path = data / child
        require(len(mounts) == 1 and mounts[0]["Type"] == "bind" and mounts[0]["RW"] and
                Path(mounts[0]["Source"]) == path and path.is_dir() and not path.is_symlink(),
                f"Expected a dedicated data/{child} directory")
        paths[path] = (service, MOUNTS[part])

    # Docker's volume filter matches volume names or container destinations.
    # A bind can also be shared through a parent or child host directory.
    def check_writers(mounts, service=None):
        for mount in mounts:
            if mount["Type"] == "bind" and mount["RW"]:
                source = Path(mount["Source"]).resolve()
                if service and paths.get(source) == (service, mount["Destination"]):
                    continue
                require(not any(source.is_relative_to(path) or path.is_relative_to(source) for path in paths),
                        "Another writable mount overlaps a data directory")

    for service, info in containers.items():
        check_writers(info["Mounts"], service)
    others = set(docker("ps", "-q", "--no-trunc").splitlines()) - {c["Id"] for c in containers.values()}
    if others:
        for line in docker("inspect", "--format", "{{json .Mounts}}", *others).splitlines():
            check_writers(json.loads(line) or [])


def inspect_source(project, ids, directory, private=None):
    containers = dict(zip(SERVICES, json.loads(docker("inspect", *ids.values()))))
    server = containers["server"]
    dev = server["Config"]["Cmd"] == ["server"]
    bind = not dev and any(m["Destination"] == MOUNTS["state"] and m["Type"] == "bind" for m in server["Mounts"])
    for name, info in containers.items():
        require(info["State"]["Running"] and info["Id"] == ids[name], f"{name} must be running")
        require(set(info["NetworkSettings"]["Networks"]) == {project + "_default"} and
                not info["HostConfig"]["ExtraHosts"], f"Unsupported {name} service network")
        check_mounts(name, info["Mounts"], bind=bind)
        for mount in info["Mounts"]:
            if mount.get("Source"):
                for path in (directory, private):
                    require(path is None or not path.resolve().is_relative_to(Path(mount["Source"])),
                            "Choose paths outside the source mounts for the backup and --secrets")
    require(dev or server["Config"]["Entrypoint"] == ["/usr/local/bin/mpcrm"], "Unsupported server image")
    settings = settings_for(environment(server), dev)
    if bind:
        check_data_dirs(project, containers, directory)
    else:
        check_volume(project, containers["db"], MOUNTS["db"], "postgres-data")
        check_volume(project, containers["redis"], MOUNTS["redis"], "redis-data")
        check_volume(project, server, MOUNTS["state"], "install-state" if dev else "state")
    data = [m for m in server["Mounts"] if m["Destination"] == MOUNTS["custom"]]
    if dev:
        work = server["Config"]["Labels"][LABEL + "project.working_dir"]
        require(len(data) == 1, "Missing development data directory")
        if data[0]["Type"] == "volume":
            check_volume(project, server, MOUNTS["custom"], "custom")
        else:
            require(data[0]["Type"] == "bind" and Path(data[0]["Source"]) == Path(work) / "mpcrm-data",
                    "Unexpected development data directory")
    else:
        require(not data, "Unexpected custom data mount")
    db, redis = environment(containers["db"]), environment(containers["redis"])
    require(all(settings[key] == db.get(key) for key in ("DB_USER", "DB_PASSWORD", "DB_NAME")) and
            settings["REDIS_PASSWORD"] == redis.get("REDIS_PASSWORD") and
            settings.get("DB_PORT", "5432") == db.get("DB_PORT") and
            settings.get("REDIS_PORT", "6379") == redis.get("REDIS_PORT") and
            db.get("PGDATA") == "/var/lib/postgresql/19/docker", "Unsupported database service settings")
    return dict(development=dev, bind=bind, settings=settings, images={k: v["Image"] for k, v in containers.items()})


def application_status(server):
    output = docker("exec", server, "mpcrm", "--output", "ndjson", "status")
    status = json.loads(output.splitlines()[-1])["data"]
    # Old daemons without installation settings use only the container
    # environment already checked by inspect_source. Newer daemons must
    # confirm their own selection before maintenance and again while paused.
    require(status.get("bundledDataServices", "settingsRevision" not in status) is True,
            "External PostgreSQL or Redis sources are unsupported. "
            "Back up the selected services separately. No local database will be copied.")
    return status


def application_state(server):
    return application_status(server)["applicationState"]


def settings_snapshot(server, config, private, revision):
    # A daemon predating installation variables has no journal or settings key.
    if not revision:
        return None
    try:
        output = docker("exec", server, "mpcrm", "--output", "ndjson", "maintenance", "settings-snapshot")
    except Error:
        raise Error("Cannot capture accepted settings. Check maintenance and the original settings-key/key.") from None
    encoded = json.loads(output.splitlines()[-1])["data"]["accepted"]
    if encoded is None:
        return None
    encrypted = base64.b64decode(encoded, validate=True)
    require(encrypted, "Missing encrypted settings")
    require(private, "Supply a new --secrets directory for settings-key/key")
    reserve(private / "settings-key")
    path = private / "settings-key/key"
    source = MOUNTS["state"] + "/" + state_root(config["development"]) + "settings-key/key"
    try:
        with path.open("xb") as key:
            os.fchmod(key.fileno(), 0o600)
            docker("exec", server, "sh", "-ec", 'test "$(readlink -f "$1")" = "$1"; exec cat "$1"',
                   "key", source, stdout=key)
    except Error:
        raise Error("Cannot read the original settings-key/key.") from None
    require(re.fullmatch(rb"[0-9a-fA-F]{64}\n?", path.read_bytes()), "Invalid settings-key/key")
    config["accepted"] = {"revision": revision, "keySha256": checksum(path)}
    return encrypted


def wait_for(check, expected, message):
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        try:
            if check() == expected:
                return
        except Error:
            pass
        time.sleep(1)
    raise Error(message)


def database_catalog(ids):
    def query(sql):
        return docker("exec", ids["db"], "sh", "-ec",
                      'PGPASSWORD="$DB_PASSWORD" psql -XwAtq -h 127.0.0.1 -p "$DB_PORT" '
                      '-U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -c "$1"', "probe", sql)

    # Never infer a legacy installation from the presence of a working directory.
    # An interrupted cleanup can leave those files after database activation.
    revision, _, stored = query("""
      SELECT digest, pg_catalog.to_regclass('mpcrm_metadata.catalog_revision') IS NOT NULL
      FROM mpcrm_data.publication_state WHERE singleton
      AND NOT EXISTS (SELECT FROM pg_database WHERE NOT datistemplate
                      AND datname NOT IN ('postgres',current_database()))""").partition("|")
    require(re.fullmatch("[a-f0-9]{64}", revision) and stored in ("t", "f"),
            "Expected one installed CRM database in a dedicated cluster")
    if stored == "t":
        require(query("SELECT digest FROM mpcrm_metadata.catalog_revision WHERE singleton") == revision,
                "Database catalog revision differs from the accepted schema")
    return revision, stored == "f"


def database_revision(ids):
    return database_catalog(ids)[0]


def redis_probe(redis):
    return docker("exec", redis, "sh", "-ec",
                  'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -e --raw -p "$REDIS_PORT" PING')


def helper(image, container, *args, **kwargs):
    docker("run", "--rm", "-i", "--network", "none", "--read-only", "--user", "0:0",
           "--pull", "never", "--volumes-from", container, "--entrypoint", "/bin/sh", image, "-ec", *args, **kwargs)


# tar does not dereference a final link by default, but it does follow
# symlinks in intermediate components such as custom/metadata.
COPY = """
    cd "$1"; shift
    for root do
        [ "$root" = . ] || test "$(readlink -f "$root")" = "$PWD/$root"
        case "$root" in
            */metadata/installed|*/metadata/maintenance) test -f "$root" && test -s "$root" || exit 1 ;;
        esac
    done
    exec tar -cf - "$@"
"""


def copy_paused(ids, config, directory, private):
    server = ids["server"]
    status = application_status(server)
    require(status["applicationState"] == "maintenance", "Manual maintenance was not confirmed")
    encrypted = settings_snapshot(server, config, private, status.get("settingsRevision"))
    config["revision"], config["legacy"] = database_catalog(ids)
    require(redis_probe(ids["redis"]) == "PONG", "Cannot verify the source Redis service")
    try:
        docker("stop", "-t", "90", ids["db"], ids["redis"])
        for item in ("db", "redis"):
            require(docker("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", ids[item]) == "exited 0",
                    f"{item} did not stop cleanly")
        for item, roots in components(config["development"], config["legacy"]).items():
            owner = ids.get(item, server)
            with (directory / (item + ".tar")).open("xb") as output:
                helper(config["images"]["server"], owner + ":ro",
                       COPY, "copy", MOUNTS[item], *roots, stdout=output)
    finally:
        docker("start", ids["db"], ids["redis"])
        wait_for(lambda: database_catalog(ids), (config["revision"], config["legacy"]), "PostgreSQL did not recover")
        wait_for(lambda: redis_probe(ids["redis"]), "PONG", "Redis did not recover")
    return encrypted


def create(project, directory, private=None):
    require(re.fullmatch("[a-z0-9][a-z0-9_-]*", project), "Supply a Compose project name")
    separate_paths(directory, private)
    with socket.socket(socket.AF_UNIX) as lock:
        lock.bind("\0mpcrm-go-backup-" + hashlib.sha256(project.encode()).hexdigest())
        ids = service_ids(project)
        config = inspect_source(project, ids, directory, private)
        server = ids["server"]
        state = application_state(server)
        require(state in ("ready", "maintenance"), "The source must be ready or in manual maintenance")
        require(private or not any(config["settings"].get(key) for key in OAUTH_SECRETS),
                "Supply a new --secrets directory for OAuth credentials")
        reserve(directory)
        if private:
            reserve(private)
        if state == "ready":
            docker("exec", server, "mpcrm", "maintenance", "enter")
        try:
            encrypted = copy_paused(ids, config, directory, private)
        finally:
            if state == "ready":
                docker("exec", server, "mpcrm", "maintenance", "leave")
                require(application_state(server) == "ready", "Check the source maintenance state")
        seal(directory, config, private, encrypted)


def compose_spec(project, config):
    dev = config["development"]
    bind = config.get("bind", False)
    env = {k: v.replace("$", "$$") for k, v in config["settings"].items()}
    sources = {"db": "postgres-data", "redis": "redis-data", "state": "install-state" if dev else "state"}
    if bind:
        sources = {part: "./data/" + child for part, child in DATA_DIRS.items()}
    if dev:
        sources["custom"] = "custom"
    mounts = {part: source + ":" + MOUNTS[part] for part, source in sources.items()}
    server = {"volumes": [mounts[part] for part in ("state", "custom", "storage") if part in mounts], "environment": env,
              "tmpfs": ["/run/mpcrm:uid=10001,gid=10001,mode=0700", "/tmp:mode=1777"]}
    if not dev:
        server["read_only"] = True
    services = {
        "server": server,
        "db": {"volumes": [mounts["db"]],
               "environment": {k: env[k] for k in ("DB_USER", "DB_NAME", "DB_PASSWORD")} |
                              {"DB_PORT": env.get("DB_PORT", "5432")},
               "command": ["postgres", "-p", env.get("DB_PORT", "5432")]},
        "redis": {"volumes": [mounts["redis"], "./start-redis.sh:/opt/mpcrm/start-redis.sh:ro"],
                  "entrypoint": ["/bin/sh", "/opt/mpcrm/start-redis.sh"],
                  "environment": {"REDIS_PASSWORD": env["REDIS_PASSWORD"],
                                  "REDIS_PORT": env.get("REDIS_PORT", "6379")}},
    }
    for name in SERVICES:
        services[name].update(image=config["images"][name], pull_policy="never")
    spec = {"name": project, "services": services, "networks": {"default": {"internal": True}}}
    if not bind:
        spec["volumes"] = {name: {} for name in sources.values()}
    return spec


UNPACK = """
    cd "$1"
    if [ "$2" = split ]; then
        # Docker has already mounted the empty child inside the new state directory.
        test "$(ls -A)" = mpcrm
        test ! -L mpcrm
        test "$(ls -A mpcrm)" = storage-data
        test ! -L mpcrm/storage-data
        test -z "$(ls -A mpcrm/storage-data)"
        chown 10001:10001 . mpcrm/storage-data
        chmod 700 . mpcrm/storage-data
    else
        test -z "$(ls -A)"
    fi
    exec tar --numeric-owner -xpf -
"""


def unpack(directory, cfg, ids, private):
    image = cfg["images"]["server"]
    for part in components(cfg["development"], cfg.get("legacy", False)):
        owner = ids.get(part, ids["server"])
        with (directory / (part + ".tar")).open("rb") as source:
            layout = "split" if cfg.get("bind") and part == "state" else "empty"
            helper(image, owner, UNPACK, "unpack", MOUNTS[part], layout, stdin=source)
    # A missing pause would start workers on restored data. Require the original
    # marker before starting any service, and fence all restored browser sessions.
    base = MOUNTS["state"] + "/" + state_root(cfg["development"])
    helper(image, ids["server"], """
        cd "$1"
        test -f metadata/maintenance
        test -s metadata/installed
        test -s sessions/identity
        test -s filestore/key
        test -s webhooks/key
        chown 10001:10001 . metadata
        chmod 700 . metadata
        umask 077
        touch sessions/recovery-required
        chown 10001:10001 sessions/recovery-required
        if [ -d custom ]; then chown 10001:10001 custom; fi
    """, "guard", base)
    if "accepted" in cfg:
        key = read_private(private, "settings-key/key", cfg["accepted"]["keySha256"])
        helper(image, ids["server"], """
            cd "$1"
            test -s settings/accepted
            test ! -e settings/trial
            umask 077
            mkdir settings-key
            cat > settings-key/key
            chown 10001:10001 settings settings/accepted settings-key settings-key/key
            chmod 700 settings settings-key
            chmod 600 settings/accepted settings-key/key
        """, "settings", base, input_data=key)


def restore(directory, target, private=None, *, trial=False):
    require(not target.resolve().is_relative_to(directory.resolve()), "Choose a target outside the backup")
    separate_paths(target, private)
    cfg = verify(directory, private)
    project = "mpcrm-recovery-" + secrets.token_hex(12)
    require(not docker("ps", "-aq", "--filter", f"label={LABEL}project={project}") and
            not docker("volume", "ls", "-q", "--filter", f"name=^{project}_") and
            not docker("network", "ls", "-q", "--filter", f"name=^{project}_"),
            "Recovery project already exists")
    for image in cfg["images"].values():
        require(docker("image", "inspect", "-f", "{{.Id}}", image) == image, "Restore the matching images first")
    require(os.pathsep not in str(target), "Choose a directory without a Compose path separator")
    reserve(target)
    # Trials use disposable volumes so the operator can clean up without
    # traversing files owned by the database and application users.
    if trial:
        cfg = {**cfg, "bind": False}
    spec = compose_spec(project, cfg)
    if cfg.get("bind"):
        reserve(target / "data")
        for child in DATA_DIRS.values():
            reserve(target / "data" / child)
    file = target / "compose.yaml"
    file.write_text(json.dumps(spec, indent=2) + "\n")
    shutil.copyfile(ROOT / "deploy/go-dev/start-redis.sh", target / "start-redis.sh")
    env = {k: v for k, v in os.environ.items() if not k.startswith("COMPOSE_")}
    env.update(COMPOSE_PROJECT_NAME=project, COMPOSE_FILE=str(file), COMPOSE_DISABLE_ENV_FILE="1")
    success = False
    try:
        docker("compose", "create", "--no-build", "--pull", "never", env=env)
        ids = service_ids(project)
        unpack(directory, cfg, ids, private)
        run("bash", ROOT / "scripts/dev/test-up.sh", "--no-build", "--pull", "never", env=env)
        wait_for(lambda: application_state(ids["server"]), "maintenance", "Restored daemon is not paused")
        if "accepted" in cfg:
            status = application_status(ids["server"])
            require(status.get("settingsRevision") == cfg["accepted"]["revision"] and
                    not {"settingsRestart", "settingsFailure", "settingsLoginOrigin"}.intersection(status),
                    "The restored settings do not match the accepted configuration")
        wait_for(lambda: bool(database_revision(ids)), True, "Restored PostgreSQL did not become ready")
        require(database_catalog(ids) == (cfg["revision"], cfg.get("legacy", False)),
                "Restored database revision or catalog storage does not match")
        wait_for(lambda: redis_probe(ids["redis"]), "PONG", "Restored Redis did not become ready")
        require(docker("exec", ids["server"], "mpcrm", "migrate", "status") == "current",
                "Restored installation failed its compatibility checks")
        success = True
        print("Verified isolated recovery of PostgreSQL, Redis and the paused Go installation.")
        if not trial:
            print(f"Restored {project} under {target}. Maintenance remains active. No file storage was copied.")
    finally:
        if trial or not success:
            try:
                docker("compose", "down", "--volumes", env=env)
            except Error:
                raise Error(f"Check temporary recovery resources in project {project}") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    for name, help_text in (("create", "Pause an installation, capture it, resume and test recovery"),
                            ("verify", "Check integrity and rehearse isolated recovery"),
                            ("restore", "Recover to a new offline Compose project in maintenance")):
        command = sub.add_parser(name, help=help_text)
        command.add_argument("backup", type=Path, help="Backup directory")
        command.add_argument("--secrets", type=Path, metavar="DIR",
                             help=("New separate directory for the settings key and service credentials. "
                                   "Required for saved settings or OAuth secrets." if name == "create" else
                                   "Matching private directory created with --secrets"))
        if name == "create":
            command.add_argument("--project", required=True, help="Exact running Compose project name")
        if name == "restore":
            command.add_argument("target", type=Path, help="New installation directory")
    args = parser.parse_args()
    directory = args.backup.absolute()
    private = args.secrets.absolute() if args.secrets else None
    if args.action == "restore":
        restore(directory, args.target.absolute(), private)
        return
    if args.action == "create":
        create(args.project, directory, private)
    with tempfile.TemporaryDirectory(prefix="mpcrm-rehearsal-") as work:
        restore(directory, Path(work) / "project", private, trial=True)
    print("Backup verified. Storage contents are excluded.")


if __name__ == "__main__":
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        main()
    except (Error, OSError, tarfile.TarError, ValueError, KeyError, TypeError, IndexError, AttributeError) as exc:
        print("Backup operation failed:", str(exc) if isinstance(exc, Error) else type(exc).__name__, file=sys.stderr)
        sys.exit(1)
