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

    def test_visible_copy_is_complete_and_every_payload_is_verified(self):
        for name in ("db", "redis", "state"):
            with tarfile.open(self.directory / f"{name}.tar", "w") as archive:
                archive.addfile(tarfile.TarInfo("mpcrm/metadata/file" if name == "state" else "data"))
        config = dict(development=False, images=dict.fromkeys(("server", "db", "redis"), "sha256:" + "a"*64),
                      revision="f"*64, settings=dict(DB_USER="u", DB_NAME="db", DB_PASSWORD="p", REDIS_PASSWORD="r"))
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
