#!/usr/bin/env python3
"""Move a running MP CRM Compose installation to local data directories, offline."""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import sys
import tempfile
from uuid import uuid4

TOOLS = Path(__file__).resolve().parent
TEMPLATE = TOOLS / "go-production/compose.yaml"
FILES = ("compose.yaml", "deploy/crm.sh", "deploy/go-backup.py")
VOLUMES = {"postgres-data": "postgres", "redis-data": "redis", "state": "state", "control": "control"}
# Use the same ownership, cluster and exclusive-use checks as physical backup.
spec = importlib.util.spec_from_file_location("backup", TOOLS / "go-backup.py")
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)
docker, require, Error = backup.docker, backup.require, backup.Error


def convert(original, template):
    """Preserve the operator's settings, including any proxy configuration."""
    prefix, end, rest = original.partition("\nvolumes:\n")
    definitions, networks, tail = rest.partition("\nnetworks:\n")
    require(end and sorted(definitions.split()) == sorted(key + ":" for key in VOLUMES),
            "Expected the standard four Compose volumes")
    require(prefix.count("\nservices:\n") == 1, "Unsupported service layout")
    prepare = template.split("\nservices:\n", 1)[1].split("\n  db:\n", 1)[0]
    prefix = prefix.replace("\nservices:\n", "\nservices:\n" + prepare + "\n")
    for service in ("db", "redis"):
        header = f"\n  {service}:\n"
        require(prefix.count(header) == 1, f"Missing {service} service")
        dependency = template.split(header, 1)[1].split("    image:", 1)[0]
        prefix = prefix.replace(header, header + dependency)
    for volume, path in VOLUMES.items():
        key = f"      - {volume}:"
        require(prefix.count(key) == (2 if volume == "control" else 1), f"Unexpected mounts for {volume}")
        prefix = prefix.replace(key, f"      - ./data/{path}:")
    state = "      - ./data/state:/var/lib/mpcrm\n"
    require(state in prefix, "Expected the standard server state mount")
    prefix = prefix.replace(state, state + "      - ./data/storage:/var/lib/mpcrm/mpcrm/storage-data\n")
    image = "${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}"
    prefix = re.sub(r"^x-crm-image: &crm-image .+\n", "", prefix, flags=re.MULTILINE)
    return prefix.replace("image: *crm-image", "image: " + image).rstrip() + "\n" + networks + tail


# The application image includes BusyBox. Copy each stopped volume exactly
# once, including hidden files. Compare file contents before splitting storage.
COPY = r"""
    set -eu
    for part in postgres redis state; do
        cd "/source/$part"
        test -z "$(find . ! -type d ! -type f -print -quit)"
        test ! -e "/target/$part"
        cp -a . "/target/$part"
        diff -qr . "/target/$part"
    done
    cd /target
    test -s postgres/19/docker/PG_VERSION
    test -d redis/appendonlydir
    test -s state/mpcrm/storage-data/.mpcrm-volume
    test -s state/mpcrm/metadata/installed
    mv state/mpcrm/storage-data storage
    sync
"""


def volume_command(image, volumes, script, target=None):
    mounts = []
    for key in ("postgres-data", "redis-data", "state"):
        name = volumes[key]["name"]
        if target:
            require(not docker("ps", "-q", "--filter", "volume=" + name), "Source volume is still in use")
        mounts.extend(["--mount", f"type=volume,source={name},target=/source/{VOLUMES[key]},readonly,volume-nocopy"])
    if target:
        mounts.extend(["--mount", f"type=bind,source={target},target=/target"])
    return docker("run", "--rm", "--network", "none", "--read-only", "--user", "0:0", "--pull", "never",
                  *mounts, "--entrypoint", "/bin/sh", image, "-ec", script)


def environment_digest(root):
    return hashlib.sha256((root / ".env").read_bytes()).hexdigest()


def replace(path, source):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(source.read_bytes())
        os.fchmod(out.fileno(), source.stat().st_mode & 0o777)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, path)


class Installation:
    def __init__(self, path):
        self.root = path.resolve(strict=True)
        self.file = self.root / "compose.yaml"
        self.data = self.root / "data"
        self.history = self.root / ".runtime" / "volume-migration"
        require("," not in str(self.root) and not self.history.parent.is_symlink() and
                not self.history.is_symlink() and (self.root / "deploy").resolve() == self.root / "deploy",
                "Use the original installation directory without symlinks or commas")
        for path in (*FILES, ".env"):
            file = self.root / path
            require(not file.is_symlink() and (file.is_file() or path == "deploy/crm.sh" and not file.exists()),
                    f"Missing or unexpected file {path}")
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("COMPOSE_", "MP_CRM_IMAGE_"))}
        self.project = self.config(self.file)["name"]
        if self.history.parent.exists():
            require(self.history.parent.stat().st_dev == self.root.stat().st_dev,
                    "The staging directory must be on the installation filesystem")

    def compose(self, *args, file=None):
        return docker("compose", "--project-directory", str(self.root), "--env-file", str(self.root / ".env"),
                      "-f", str(file or self.file), *args, env=self.env)

    def config(self, file):
        return json.loads(self.compose("config", "--format", "json", file=file))

    def preflight(self, old, new):
        require(new["name"] == self.project and set(old["services"]) == {"server", "db", "redis", "install", "proxy"}
                and set(old.get("volumes", {})) == set(VOLUMES) and not new.get("volumes"),
                "Expected the MP CRM production project with dedicated named volumes")
        for key in VOLUMES:
            require(old["volumes"][key]["name"] == self.project + "_" + key, "Unexpected volume name")
        ids = backup.service_ids(self.project)
        source = backup.inspect_source(self.project, ids, self.history)
        require(not source["development"] and not source["bind"], "Expected the original release installation")
        require(backup.application_state(ids["server"]) == "ready" and backup.redis_probe(ids["redis"]) == "PONG",
                "Start from a healthy installation")
        server = json.loads(docker("inspect", ids["server"]))[0]
        backup.check_volume(self.project, server, "/run/mpcrm", "control")
        for name in old["services"]:
            cid = self.compose("ps", "-aq", name)
            container, = json.loads(docker("inspect", cid))
            labels = container["Config"]["Labels"]
            require(labels[backup.LABEL + "project.working_dir"] == str(self.root) and
                    labels[backup.LABEL + "service"] == name, "Different installation owns this Compose project")
            image = new["services"][name]["image"]
            require(docker("image", "inspect", "-f", "{{.Id}}", image) == container["Image"] and
                    old["services"][name]["image"] == image,
                    "Use the same installed image tags for the move. Update separately.")
            for key, value in new["services"][name].get("environment", {}).items():
                require(backup.environment(container).get(key) == value, f"Pending settings change for {name}")
        require(new["services"]["prepare"]["image"] == old["services"]["server"]["image"],
                "Set the installed image repository and tag in .env before moving")
        image = source["images"]["server"]
        used = volume_command(image, old["volumes"], "du -sk /source/postgres /source/redis /source/state")
        size = sum(int(line.split()[0]) for line in used.splitlines()) * 1024
        free = shutil.disk_usage(self.root).free
        print(f"{self.project}: approximately {size:,} bytes to copy, {free:,} bytes available.", flush=True)
        require(free > size, "Insufficient space for a separate, verified copy")
        return ids, image, backup.database_revision(ids)

    def start(self):
        self.compose("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "600")

    def rollback(self):
        old = self.history / "compose.yaml"
        require(old.is_file() and self.config(old)["name"] == self.project, "No matching saved configuration")
        receipt = json.loads((self.history / "source.json").read_bytes())
        require(receipt["project"] == self.project and receipt["root"] == str(self.root) and
                receipt["environment"] == environment_digest(self.root),
                "Project or environment changed since the move. Refusing to switch storage.")
        volumes = self.config(old)["volumes"]
        containers = set(self.compose("ps", "-aq", "--no-trunc").splitlines())
        for cid in containers:
            require(docker("inspect", "-f", '{{index .Config.Labels "com.docker.compose.project.working_dir"}}',
                           cid) == str(self.root), "Another installation owns the project")
        for key in VOLUMES:
            name = volumes[key]["name"]
            info, = json.loads(docker("volume", "inspect", name))
            require(name == self.project + "_" + key and info["CreatedAt"] == receipt["volumes"][key] and
                    (info["Labels"] or {}).get(backup.LABEL + "project") == self.project,
                    "Original volume unavailable or replaced")
            writers = set(docker("ps", "-q", "--no-trunc", "--filter", "volume=" + name).splitlines())
            require(writers <= containers, "Another project is using the original volume")
        current = self.file.read_bytes()
        require(current in (old.read_bytes(), (self.history / "new.yaml").read_bytes()),
                "Compose has changed since migration. Refusing to overwrite it.")
        self.compose("stop")
        for path in FILES:
            source = self.history / path
            if source.is_file():
                replace(self.root / path, source)
            elif path == "deploy/crm.sh" and (self.root / path).exists():
                os.replace(self.root / path, self.history / "added-crm.sh")
        self.start()
        identity = self.history / "copy-id"
        if identity.is_file() and self.data.exists() and not self.data.is_symlink():
            stat = self.data.stat()
            if identity.read_text() == f"{stat.st_dev}:{stat.st_ino}":
                self.data.rename(self.history / "copy")
        archived = self.history.with_name("rollback-" + uuid4().hex)
        self.history.rename(archived)
        print("Original volumes are active. Migration files retained in", archived)

    def move(self, check=False):
        old = self.config(self.file)
        if "prepare" in old["services"] and not old.get("volumes"):
            require(self.data.is_dir(), "Local Compose selected without its data directory")
            ids = backup.service_ids(self.project)
            source = backup.inspect_source(self.project, ids, self.history)
            owner = docker("inspect", "-f", '{{index .Config.Labels "com.docker.compose.project.working_dir"}}',
                           ids["server"])
            require(owner == str(self.root) and source["bind"] and backup.application_state(ids["server"]) == "ready" and
                    backup.redis_probe(ids["redis"]) == "PONG", "Check installation readiness and mounts")
            print("Already using local data directories.")
            return
        require(not os.path.lexists(self.data) and not self.history.exists(),
                "Existing data or migration directory. No files have been overwritten.")
        with tempfile.TemporaryDirectory(dir=self.root) as temporary:
            work = Path(temporary)
            new = work / "new.yaml"
            new.write_text(convert(self.file.read_text(), TEMPLATE.read_text()))
            ids, image, revision = self.preflight(old, self.config(new))
            if check:
                print("Preflight passed. No services stopped.")
                return
            volumes = {k: json.loads(docker("volume", "inspect", v["name"]))[0]["CreatedAt"]
                       for k, v in old["volumes"].items()}
            (work / "source.json").write_text(json.dumps({
                "root": str(self.root), "project": self.project, "environment": environment_digest(self.root),
                "volumes": volumes,
            }))
            for path in FILES:
                if (self.root / path).exists():
                    (work / path).parent.mkdir(exist_ok=True)
                    shutil.copy2(self.root / path, work / path)
            self.history.parent.mkdir(mode=0o700, exist_ok=True)
            work.rename(self.history)

        print("Stopping this project and copying its data. Original volumes will be retained.", flush=True)
        try:
            self.compose("stop", "proxy")
            self.compose("stop", "server")
            self.compose("stop", "db", "redis")
            for name, cid in ids.items():
                status = docker("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", cid)
                require(status == "exited 0", f"{name} did not stop cleanly ({status})")
            staging = self.history / "copy"
            staging.mkdir(mode=0o711)
            staging.chmod(0o711)
            volume_command(image, old["volumes"], COPY, staging)
            stat = staging.stat()
            (self.history / "copy-id").write_text(f"{stat.st_dev}:{stat.st_ino}")
            require(not os.path.lexists(self.data), "The data directory was created during migration")
            staging.rename(self.data)
            for path in FILES[1:]:
                replace(self.root / path, TOOLS / Path(path).name)
            replace(self.file, self.history / "new.yaml")
            # Check the copied database and storage before exposing the proxy.
            self.compose("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "180", "server")
            ids = backup.service_ids(self.project)
            require(backup.database_revision(ids) == revision and backup.redis_probe(ids["redis"]) == "PONG"
                    and backup.application_state(ids["server"]) == "ready", "Copied installation failed verification")
            self.start()
        except BaseException:
            print("Migration interrupted. Restoring original configuration.", file=sys.stderr)
            self.rollback()
            raise
        print("Migration complete. Active data directory:", self.data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", nargs="?", type=Path, default=Path.cwd())
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="Check ownership, configuration and space without downtime")
    mode.add_argument("--rollback", action="store_true", help="Return to the original volumes and archive the copy under .runtime/")
    args = parser.parse_args()
    instance = Installation(args.directory)
    with socket.socket(socket.AF_UNIX) as lock:
        lock.bind("\0mpcrm-go-backup-" + hashlib.sha256(instance.project.encode()).hexdigest())
        if args.rollback:
            instance.rollback()
        else:
            instance.move(args.check)


if __name__ == "__main__":
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        main()
    except (Error, OSError, ValueError, KeyError) as error:
        sys.exit(f"Migration error: {error}")
