"""Contract checks for the host CLI. Docker round trips run in test-go-production.sh."""

import io
import json
import runpy
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


class BackupTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cli = SimpleNamespace(**runpy.run_path(str(Path(__file__).parents[1] / "go-backup.py")))

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)

    def test_backup_copies_only_crm_configuration_and_requires_local_endpoints(self):
        env = dict(DB_USER="u", DB_NAME="db", DB_PASSWORD="p", REDIS_PASSWORD="r", OTHER_PASSWORD="foreign")
        settings = self.cli.settings_for(env, False)
        self.assertNotIn("OTHER_PASSWORD", settings)
        self.assertEqual(settings["DB_PASSWORD"], "p")
        for key, value in (("DB_HOST", "external"), ("REDIS_HOST", "external"),
                           ("STORAGE_DIR", "/srv/storage"), ("METADATA_DIR", "/tmp/other"),
                           ("MPCRM_ENV_FILE", "/host/credentials"), ("XDG_STATE_HOME", "/tmp")):
            with self.subTest(key=key), self.assertRaises(self.cli.Error):
                self.cli.settings_for({**env, key: value}, False)

    def test_workflow_and_provider_inputs_survive_without_host_controls(self):
        settings = dict(DB_USER="u", DB_NAME="db", DB_PASSWORD="p", REDIS_PASSWORD="r",
                        WORKFLOW_HTTP_ORIGINS="https://hooks.example.org",
                        GOOGLE_OAUTH_CLIENT_ID="first", GOOGLE_OAUTH_CLIENT_SECRET="private$google",
                        YANDEX_OAUTH_CLIENT_ID="second", YANDEX_OAUTH_CLIENT_SECRET="private-yandex",
                        SSL_CERT_FILE="/etc/ssl/cert.pem", SSL_CERT_DIR="/etc/ssl/certs")
        env = dict(**settings, COMPOSE_FILE="ignored", OTHER_SECRET="ignored")
        self.assertTrue(settings == self.cli.settings_for(env, False))

    def test_create_rechecks_accepted_data_sources_before_stopping_or_copying(self):
        ids = {name: name for name in self.cli.SERVICES}
        for external_at in ("ready", "maintenance"):
            with self.subTest(external_at=external_at):
                state = "ready"
                calls = []

                def docker(*args):
                    nonlocal state
                    calls.append(args)
                    if args == ("exec", "server", "mpcrm", "--output", "ndjson", "status"):
                        return json.dumps({"data": {"applicationState": state, "settingsRevision": "active",
                                                    "bundledDataServices": state != external_at}})
                    if args[:4] == ("exec", "server", "mpcrm", "maintenance"):
                        state = "ready" if args[-1] == "leave" else "maintenance"
                        return ""
                    self.fail(f"Unexpected Docker call {args}")

                directory = self.directory / external_at
                with patch.dict(self.cli.create.__globals__, docker=docker, service_ids=lambda _: ids,
                                inspect_source=lambda *_: {"settings": {}}):
                    with self.assertRaisesRegex(self.cli.Error, "External"):
                        self.cli.create("mpcrm-test-" + self.directory.name, directory)
                self.assertEqual(state, "ready")
                if external_at == "ready":
                    self.assertEqual(len(calls), 1)
                    self.assertFalse(directory.exists())

    def test_create_requires_settings_key_destination_before_stopping_databases(self):
        ids = {name: name for name in self.cli.SERVICES}
        state = "ready"

        def docker(*args):
            nonlocal state
            if args[-1] == "status":
                return json.dumps({"data": {"applicationState": state, "settingsRevision": "active",
                                            "bundledDataServices": True}})
            if args[-1] == "settings-snapshot":
                self.assertEqual(state, "maintenance")
                return json.dumps({"data": {"accepted": "Zml4dHVyZQ=="}})
            if args[-1] in ("enter", "leave"):
                state = "maintenance" if args[-1] == "enter" else "ready"
                return ""
            self.fail("Unexpected Docker command")

        directory = self.directory / "backup"
        with patch.dict(self.cli.create.__globals__, docker=docker, service_ids=lambda _: ids,
                        inspect_source=lambda *_: {"development": False, "settings": {}}):
            with self.assertRaisesRegex(self.cli.Error, "--secrets"):
                self.cli.create("mpcrm-test-" + self.directory.name, directory)
        self.assertEqual(state, "ready")

    def test_rejects_storage_payloads_links_and_unsafe_paths(self):
        path = self.directory / "state.tar"
        for name in ("mpcrm/storage-data/.mpcrm-volume", "mpcrm/storage-data/files/_staged/upload",
                     "mpcrm/storage-data/logs/log", "../outside", "/absolute", "mpcrm/sessions/../../bad",
                     "mpcrm/webhooks/link"):
            with self.subTest(name=name):
                with tarfile.open(path, "w") as archive:
                    info = tarfile.TarInfo(name)
                    if name.endswith("/link"):
                        info.type = tarfile.SYMTYPE
                        info.linkname = "/outside"
                    archive.addfile(info, io.BytesIO())
                with self.assertRaises(self.cli.Error):
                    self.cli.check_members(path, ("mpcrm/sessions", "mpcrm/webhooks"))

    def snapshot_parts(self):
        for name in ("db", "redis", "state"):
            with tarfile.open(self.directory / f"{name}.tar", "w") as archive:
                for path in (("mpcrm/metadata/installed", "mpcrm/metadata/maintenance") if name == "state" else ("data",)):
                    member = tarfile.TarInfo(path)
                    member.size = 2
                    archive.addfile(member, io.BytesIO(b"ok"))
        return dict(development=False, images=dict.fromkeys(("server", "db", "redis"), "sha256:" + "a"*64),
                    revision="f"*64, settings=dict(DB_USER="u", DB_NAME="db", DB_PASSWORD="p", REDIS_PASSWORD="r"))

    def test_database_catalog_backup_requires_both_exact_marker_files(self):
        config = self.snapshot_parts()
        installed, maintenance = "mpcrm/metadata/installed", "mpcrm/metadata/maintenance"
        for members in ((installed,), (maintenance,), (installed, maintenance, installed + "/child")):
            with self.subTest(members=members):
                with tarfile.open(self.directory / "state.tar", "w") as archive:
                    for name in members:
                        member = tarfile.TarInfo(name)
                        member.size = 2
                        archive.addfile(member, io.BytesIO(b"ok"))
                self.cli.seal(self.directory, config)
                with self.assertRaises(self.cli.Error):
                    self.cli.verify(self.directory)

    def test_database_catalog_backup_excludes_working_files_and_journals(self):
        # The archive roots also drive the read-only Docker helper. Exercise
        # its tar selection with both supported paths and neighbouring data.
        for development in (False, True):
            with self.subTest(development=development):
                prefix = self.cli.state_root(development)
                root = self.directory / str(development)
                markers = ("metadata/installed", "metadata/maintenance")
                protected = ("sessions/identity", "filestore/key", "webhooks/key", *markers)
                for name in (*protected, "metadata/pending", "custom/metadata/definition/objects/Order.json",
                             "storage-data/ordinary", "settings-key/key"):
                    path = root / prefix / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text("private")
                if development:
                    for name in ("requested", "installed", "history", "serving"):
                        (root / name).touch()
                parts = self.cli.components(development)
                self.assertEqual(set(parts), {"db", "redis", "state"})
                content = subprocess.check_output(["sh", "-ec", self.cli.COPY, "copy", str(root), *parts["state"]])
                with tarfile.open(fileobj=io.BytesIO(content)) as archive:
                    files = {m.name.removeprefix(prefix) for m in archive if m.isfile() and m.name.startswith(prefix)}
                    self.assertEqual(files, set(protected))

    def test_capture_selects_format_from_the_paused_database_and_rejects_drift(self):
        ids = {name: name for name in self.cli.SERVICES}
        for version in ("v1", "v2", "drift"):
            with self.subTest(version=version):
                config = self.snapshot_parts()
                directory = self.directory / version
                directory.mkdir()
                copied = []

                def docker(*args):
                    if args[-1] == "status":
                        return json.dumps({"data": {"applicationState": "maintenance"}})
                    if args[:2] == ("exec", "db"):
                        if "publication_state" in args[-1]:
                            return config["revision"] + ("|f" if version == "v1" else "|t")
                        if "catalog_revision" in args[-1]:
                            return "b"*64 if version == "drift" else config["revision"]
                    if args[:2] == ("exec", "redis"):
                        return "PONG"
                    if args[0] in ("stop", "start"):
                        self.assertNotEqual(version, "drift")
                        return ""
                    if args[0] == "inspect":
                        return "exited 0"
                    self.fail(f"Unexpected command {args}")

                def helper(image, owner, script, command, root, *paths, stdout):
                    copied.extend(paths)
                    with tarfile.open(fileobj=stdout, mode="w") as archive:
                        for path in paths:
                            member = tarfile.TarInfo(path)
                            member.size = 2
                            archive.addfile(member, io.BytesIO(b"ok"))

                with patch.dict(self.cli.copy_paused.__globals__, docker=docker, helper=helper):
                    if version == "drift":
                        with self.assertRaisesRegex(self.cli.Error, "catalog revision"):
                            self.cli.copy_paused(ids, config, directory, None)
                        self.assertEqual(copied, [])
                        continue
                    self.cli.copy_paused(ids, config, directory, None)
                self.assertEqual("mpcrm/custom/metadata" in copied, version == "v1")
                self.cli.seal(directory, config)
                manifest = json.loads((directory / "manifest.json").read_bytes())
                self.assertEqual(manifest["format"], "mpcrm-go-compose-" + version)
                self.cli.verify(directory)

    def test_legacy_backup_verifies_and_unpacks_the_original_sources(self):
        cfg = self.snapshot_parts()
        ids = {k: k for k in self.cli.SERVICES}
        document = b'{"fields":{"name":{"type":"short_text"}}}'
        for development in (False, True):
            with self.subTest(development=development):
                cfg["development"] = development
                if development:
                    cfg["settings"]["STORAGE_DIR"] = "/data/mpcrm/storage"
                prefix = self.cli.state_root(development)
                item = "custom" if development else "state"
                source = ("" if development else prefix) + "custom/metadata/definition/objects/Invoice.json"
                with tarfile.open(self.directory / "state.tar", "w") as archive:
                    for name in ("metadata/installed", "metadata/maintenance", "sessions/identity",
                                 "filestore/key", "webhooks/key"):
                        member = tarfile.TarInfo(prefix + name)
                        member.size = 2
                        archive.addfile(member, io.BytesIO(b"ok"))
                with tarfile.open(self.directory / (item + ".tar"), "w" if development else "a") as archive:
                    member = tarfile.TarInfo(source)
                    member.size = len(document)
                    archive.addfile(member, io.BytesIO(document))
                manifest = self.directory / "manifest.json"
                manifest.write_text(json.dumps({"format": "mpcrm-go-compose-v1", "config": cfg,
                    "sha256": {p.name: self.cli.checksum(p) for p in self.directory.glob("*.tar")}}))
                (self.directory / "manifest.sha256").write_text(self.cli.checksum(manifest) + "\n")
                unpacked = []

                def helper(image, container, command, action, mount, *args, stdin=None):
                    if action == "unpack" and mount == self.cli.MOUNTS[item]:
                        with tarfile.open(fileobj=stdin) as archive:
                            unpacked.append(archive.extractfile(source).read())

                with patch.dict(self.cli.unpack.__globals__, helper=helper):
                    self.cli.unpack(self.directory, self.cli.verify(self.directory), ids, None)
                self.assertEqual(unpacked, [document])
                if development:
                    (self.directory / "custom.tar").unlink()
                    with self.assertRaisesRegex(self.cli.Error, "missing backup component"):
                        self.cli.verify(self.directory)

    def test_kanban_switches_and_expression_depth_reach_the_recovered_server(self):
        config = self.snapshot_parts()
        inputs = dict(MP_KANBAN_IN_COND="false", MP_KANBAN_OUT_COND="true", MP_KANBAN_TRANS="true",
                      MP_KANBAN_IN_AUTO="false", MP_KANBAN_OUT_AUTO="true",
                      MP_KANBAN_IN_REQUIRED="false", MP_KANBAN_OUT_REQUIRED="true", MP_EXPRESSION_MAX_HOPS="0")
        config["settings"] = self.cli.settings_for({**config["settings"], **inputs}, False)
        self.cli.seal(self.directory, config)
        spec = self.cli.compose_spec("mpcrm-recovery-abc", self.cli.verify(self.directory))
        recovered = spec["services"]["server"]["environment"]
        self.assertEqual({name: recovered.get(name) for name in inputs}, inputs)

    def test_process_secrets_need_a_separate_private_directory(self):
        config = self.snapshot_parts()
        config["settings"].update(GOOGLE_OAUTH_CLIENT_SECRET="synthetic$secret", DB_PASSWORD="synthetic-db")
        with self.assertRaisesRegex(self.cli.Error, "--secrets"):
            self.cli.seal(self.directory, config)
        self.assertFalse((self.directory / "manifest.json").exists())
        with tempfile.TemporaryDirectory() as private:
            private = Path(private)
            self.cli.seal(self.directory, config, private)
            self.assertNotIn("synthetic", (self.directory / "manifest.json").read_text())
            file = private / "environment.json"
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            with self.assertRaisesRegex(self.cli.Error, "--secrets"):
                self.cli.verify(self.directory)
            self.assertTrue(self.cli.verify(self.directory, private)["settings"] == config["settings"])
            file.write_text("{}")
            with self.assertRaisesRegex(self.cli.Error, "environment"):
                self.cli.verify(self.directory, private)

    def test_snapshot_accepts_only_the_encrypted_file_and_a_matching_separate_key(self):
        config = self.snapshot_parts()
        config["settings"] = self.cli.settings_for(dict(config["settings"], MP_EXPRESSION_MAX_HOPS="5"), False)
        settings = "mpcrm/settings/accepted"
        key = b"ac" * 32 + b"\n"
        with tempfile.TemporaryDirectory() as private:
            private = Path(private)
            def docker(*args, stdout=None):
                if args[-2:] == ("maintenance", "settings-snapshot"):
                    return json.dumps({"data": {"accepted": "Zml4dHVyZQ=="}})
                self.assertNotIn(key.decode().strip(), str(args))
                stdout.write(key)

            with patch.dict(self.cli.create.__globals__, docker=docker):
                with self.assertRaisesRegex(self.cli.Error, "--secrets"):
                    self.cli.settings_snapshot("server", config, None, "active")
                encrypted = self.cli.settings_snapshot("server", config, private, "active")
            self.cli.seal(self.directory, config, private, encrypted)
            with tarfile.open(self.directory / "state.tar") as archive:
                self.assertEqual(archive.getnames(), ["mpcrm/metadata/installed", "mpcrm/metadata/maintenance", settings])
                self.assertEqual(archive.extractfile(settings).read(), b"fixture")
            self.assertFalse(key.rstrip() in (self.directory / "manifest.json").read_bytes())
            verified = self.cli.verify(self.directory, private)
            self.assertEqual(verified["accepted"]["revision"], "active")
            spec = self.cli.compose_spec("mpcrm-recovery-abc", verified)
            self.assertEqual(spec["services"]["server"]["environment"]["MP_EXPRESSION_MAX_HOPS"], "5")
            path = private / "settings-key/key"
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            for content in (b"b" * 64 + b"\n", None):
                if content:
                    path.write_bytes(content)
                else:
                    path.unlink()
                with self.assertRaisesRegex(self.cli.Error, "settings-key/key") as raised:
                    self.cli.verify(self.directory, private)
                self.assertNotIn("b" * 64, str(raised.exception))
                with tempfile.TemporaryDirectory() as destination:
                    target = Path(destination) / "new"
                    result = subprocess.run(["python3", "-I", self.cli.__file__, "restore", str(self.directory),
                                             str(target), "--secrets", str(private)], capture_output=True)
                    self.assertEqual(result.returncode, 1)
                    self.assertIn(b"settings-key/key", result.stderr)
                    self.assertNotIn(b"b" * 64, result.stderr)
                    self.assertEqual(result.stdout, b"")
                    self.assertFalse(target.exists())
            path.write_bytes(key)
            path.chmod(0o600)
            with tarfile.open(self.directory / "state.tar", "a") as archive:
                archive.addfile(tarfile.TarInfo("mpcrm/settings/trial"))
            with self.assertRaisesRegex(self.cli.Error, "Unexpected member"):
                self.cli.check_members(self.directory / "state.tar", self.cli.components(False)["state"],
                                       accepted=settings)

    def test_visible_copy_is_complete_and_every_payload_is_verified(self):
        config = self.snapshot_parts()
        self.cli.seal(self.directory, config)
        self.assertEqual(config, self.cli.verify(self.directory))
        for filename in ("db.tar", "redis.tar", "state.tar", "manifest.json"):
            with self.subTest(filename=filename):
                path = self.directory / filename
                original = path.read_bytes()
                path.write_bytes(original + b"bad")
                with self.assertRaises(self.cli.Error):
                    self.cli.verify(self.directory)
                path.write_bytes(original)

    def test_isolated_compose_uses_pinned_images_no_host_ports_and_no_source_mounts(self):
        env = dict(DB_NAME="crm", DB_USER="user", DB_PASSWORD="x$${VALUE}", REDIS_PASSWORD="r")
        images = dict.fromkeys(("db", "redis", "server"), "sha256:" + "c"*64)
        spec = self.cli.compose_spec("mpcrm-recovery-abc", dict(development=False, images=images, settings=env))
        self.assertTrue(spec["networks"]["default"]["internal"])
        for name, service in spec["services"].items():
            self.assertEqual(service["image"], images[name])
            self.assertNotIn("ports", service)
            self.assertNotIn("build", service)
            self.assertNotIn("privileged", service)
            self.assertNotIn("external", json.dumps(service))
        self.assertNotIn("docker.sock", json.dumps(spec))
        self.assertEqual(spec["services"]["server"]["environment"]["DB_PASSWORD"], env["DB_PASSWORD"].replace("$", "$$"))

    def test_unknown_database_and_overlaid_custom_paths_are_refused(self):
        for service, mount in (("db", "/var/lib/postgresql/19"), ("redis", "/data/files"),
                               ("server", "/data/mpcrm/custom/metadata"), ("server", "/var/lib/mpcrm/mpcrm")):
            with self.subTest(service=service, mount=mount), self.assertRaises(self.cli.Error):
                self.cli.check_mounts(service, [{"Destination": mount}])

    def test_member_selection_never_follows_indirect_storage_root(self):
        custom = self.directory / "custom"
        storage = self.directory / "storage"
        (storage / "metadata").mkdir(parents=True)
        (storage / "metadata" / "secret").write_text("never copy")
        custom.symlink_to(storage)
        command = ["sh", "-ec", self.cli.COPY, "copy", str(self.directory), "custom/metadata"]
        refused = subprocess.run(command, capture_output=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(refused.stdout, b"")
        custom.unlink()
        (custom / "metadata").mkdir(parents=True)
        (custom / "metadata" / "approved").write_text("definition")
        content = subprocess.check_output(command)
        self.assertIn(b"definition", content)
        self.assertNotIn(b"never copy", content)

    def test_wrong_volume_fails_before_docker_access(self):
        source = {"Mounts": [{"Destination": "/data", "Type": "volume", "Name": "other_redis-data"}]}
        with self.assertRaises(self.cli.Error):
            self.cli.check_volume("one", source, "/data", "redis-data")

    def production_containers(self):
        project = "fixture"
        containers = {}
        env = ["DB_USER=u", "DB_NAME=db", "DB_PASSWORD=p", "REDIS_PASSWORD=r",
               "PGDATA=/var/lib/postgresql/19/docker", "DB_PORT=5432", "REDIS_PORT=6379"]
        for service in self.cli.SERVICES:
            labels = {self.cli.LABEL + "project": project, self.cli.LABEL + "service": service,
                      self.cli.LABEL + "project.working_dir": str(self.directory)}
            containers[service] = dict(
                Id=service, State={"Running": True}, Mounts=[], Image="sha256:" + "a"*64,
                Config=dict(Cmd=["start"], Entrypoint=["/usr/local/bin/mpcrm"], Env=env, Labels=labels),
                NetworkSettings={"Networks": {project + "_default": {}}}, HostConfig={"ExtraHosts": None})
        for part, child in self.cli.DATA_DIRS.items():
            path = self.directory / "data" / child
            path.mkdir(parents=True, exist_ok=True)
            service = part if part in containers else "server"
            containers[service]["Mounts"].append(
                dict(Type="bind", RW=True, Source=str(path), Destination=self.cli.MOUNTS[part]))
        return containers

    def inspect(self, containers, *, other=None, directory=None):
        ids = {key: key for key in containers}

        def docker(*args):
            if args == ("inspect", *ids):
                return json.dumps(list(containers.values()))
            if args == ("ps", "-q", "--no-trunc"):
                return "\n".join([*ids, "another"])
            if args == ("inspect", "--format", "{{json .Mounts}}", "another"):
                return json.dumps([other] if other else [])
            self.fail(f"Unexpected Docker call {args}")

        with patch.dict(self.cli.inspect_source.__globals__, docker=docker):
            return self.cli.inspect_source("fixture", ids, directory or self.directory / "backup")

    def test_bind_backup_recovers_to_its_own_directories_but_excludes_file_storage(self):
        config = self.inspect(self.production_containers())
        self.assertTrue(config["bind"])
        self.assertNotIn(str(self.directory), json.dumps(config))
        self.assertNotIn("storage", self.cli.components(False))
        self.assertNotIn("mpcrm/storage-data", self.cli.components(False)["state"])
        spec = self.cli.compose_spec("recovery", config)
        self.assertNotIn("volumes", spec)
        self.assertEqual(spec["services"]["db"]["volumes"], ["./data/postgres:/var/lib/postgresql"])
        self.assertIn("./data/redis:/data", spec["services"]["redis"]["volumes"])
        self.assertEqual(spec["services"]["server"]["volumes"],
                         ["./data/state:/var/lib/mpcrm", "./data/storage:/var/lib/mpcrm/mpcrm/storage-data"])
        self.assertIn("volumes", self.cli.compose_spec("trial", {**config, "bind": False}))

    def test_only_exact_dedicated_bind_paths_are_accepted(self):
        data = self.directory / "data"
        for field, value in (("Source", str(data / "state")), ("Type", "volume"), ("RW", False),
                             ("Destination", "/var/lib/mpcrm/mpcrm/metadata")):
            containers = self.production_containers()
            containers["server"]["Mounts"][1][field] = value
            with self.subTest(field=field), self.assertRaises(self.cli.Error):
                self.inspect(containers)
        containers = self.production_containers()
        with self.assertRaisesRegex(self.cli.Error, "outside"):
            self.inspect(containers, directory=data / "postgres" / "snapshot")
        containers["db"]["Config"]["Labels"][self.cli.LABEL + "project.working_dir"] = "/other"
        with self.assertRaisesRegex(self.cli.Error, "owner"):
            self.inspect(containers)
        containers = self.production_containers()
        (data / "redis").rmdir()
        (data / "redis").symlink_to(data / "postgres")
        with self.assertRaisesRegex(self.cli.Error, "data/redis"):
            self.inspect(containers)

    def test_another_container_cannot_write_through_parent_or_child_bind(self):
        data = self.directory / "data"
        containers = self.production_containers()
        for source in (data, data / "storage", data / "postgres/19", data / "state/mpcrm"):
            with self.subTest(source=source), self.assertRaisesRegex(self.cli.Error, "overlaps"):
                self.inspect(containers, other=dict(Type="bind", Source=str(source), RW=True))
        self.inspect(containers, other=dict(Type="bind", Source=str(data / "control"), RW=True))
        containers["db"]["Mounts"].append(dict(Type="bind", Source=str(data), Destination="/other", RW=True))
        with self.assertRaisesRegex(self.cli.Error, "overlaps"):
            self.inspect(containers)

    def test_restore_refuses_unexpected_files_in_split_state_mount(self):
        state = self.directory / "state"
        storage = state / "mpcrm/storage-data"
        storage.mkdir(parents=True)
        for directory in (state, storage.parent, storage):
            file = directory / ".existing"
            file.write_text("unchanged")
            refused = subprocess.run(["sh", "-ec", self.cli.UNPACK, "unpack", str(state), "split"],
                                     input=b"", capture_output=True)
            self.assertNotEqual(refused.returncode, 0)
            self.assertEqual(refused.stderr, b"")
            self.assertEqual(file.read_text(), "unchanged")
            file.unlink()

    def test_restore_cannot_modify_the_backup_directory(self):
        target = self.directory / "restored"
        with self.assertRaisesRegex(self.cli.Error, "outside"):
            self.cli.restore(self.directory, target)
        self.assertFalse(target.exists())

    def test_optional_compose_settings_without_values_stay_absent(self):
        env = self.cli.environment({"Config": {"Env": ["MAX_UPLOAD_SIZE_MIB", "HTTP_HOST=",
                                                      "DB_PASSWORD=test=value"]}})
        self.assertEqual(env, {"HTTP_HOST": "", "DB_PASSWORD": "test=value"})

    def test_existing_directory_and_symlink_are_untouched(self):
        file = self.directory / "state"
        file.write_text("unchanged")
        link = self.directory / "link"
        link.symlink_to(self.directory)
        for path in (self.directory, link):
            with self.assertRaises(self.cli.Error):
                self.cli.reserve(path)
        self.assertEqual(file.read_text(), "unchanged")


if __name__ == "__main__":
    unittest.main()
