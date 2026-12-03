"""Public pipe/terminal contract and private configuration encoding."""

import sys
import os
from pathlib import Path
import pty
import select
import shlex
import subprocess
import tempfile
import time
import unittest

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))
import install as installer


class InstallTests(unittest.TestCase):
    def test_dotenv_round_trip_in_compose(self):
        value = """ spaces #' \\" $VAR ${COMPOSE_PROJECT_NAME} \\ """
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".env").write_text(installer.env_line("OPERATOR_VALUE", value))
            (root / "compose.yaml").write_text("services:\n  app:\n    image: test\n")
            output = subprocess.check_output(
                ["docker", "compose", "config", "--environment"], cwd=root, text=True
            )
            self.assertIn("OPERATOR_VALUE=" + value, output.splitlines())

    def test_piped_entry_uses_terminal_and_pins_modules(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            revision = "a" * 40
            # Only replace network transfer and preflight. Run the actual public
            # entry, pinned loader, dialogue, secret reads and cancellation path.
            curl = root / "curl"
            curl.write_text("""#!/usr/bin/env bash
set -eu
dest=/dev/stdout
for ((i=1;i<=$#;i++)); do
  case ${!i} in
    https://*) url=${!i} ;;
    -o) ((i+=1)); dest=${!i} ;;
  esac
done
case $url in
  */commits/main) echo "$REVISION" ;;
  */main/deploy/install-main.sh) cat "$REAL_DEPLOY/install-main.sh" ;;
  *"/$REVISION/deploy/install-host.sh")
    echo 'host_prepare() { :; }; host_run() { "$@"; }; host_check_project() { :; }; host_check_port() { :; }' > "$dest" ;;
  *"/$REVISION/deploy/"*) cat "$REAL_DEPLOY/${url##*/}" > "$dest" ;;
  *) exit 91 ;;
esac
""")
            curl.chmod(0o700)
            target = root / "instance"
            pid, terminal = pty.fork()
            if pid == 0:
                env = {
                    **os.environ,
                    "PATH": str(root) + ":" + os.environ["PATH"],
                    "REVISION": revision,
                    "REAL_DEPLOY": str(DEPLOY),
                }
                env.pop("MP_CRM_INSTALLER_DIR", None)
                os.chdir(root)
                os.execve(
                    "/bin/bash",
                    [
                        "bash",
                        "-c",
                        "/usr/bin/curl -fsSL "
                        + shlex.quote((DEPLOY / "install-dev.sh").as_uri())
                        + " | bash",
                    ],
                    env,
                )
            prompts = iter(
                [
                    ("English", ""),
                    ("Installation directory", str(target)),
                    ("Git branch", ""),
                    ("Public domain", ""),
                    ("Web port", ""),
                    ("PostgreSQL (", ""),
                    ("Redis (", ""),
                    ("Customize database", ""),
                    ("Administrator email", "tester@example.org"),
                    ("Login (", "tester.name"),
                    ("Display name", "Example Person"),
                    ("Administrator password", "short"),
                    ("Administrator password", "private-test-value"),
                    ("Confirm password", "private-test-value"),
                    ("Connect external S3", ""),
                    ("Install and start?", "no"),
                ]
            )
            transcript = bytearray()
            pending = bytearray()
            prompt = next(prompts)
            try:
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    if not select.select([terminal], [], [], 0.2)[0]:
                        continue
                    try:
                        chunk = os.read(terminal, 8192)
                    except OSError:
                        break
                    if not chunk:
                        break
                    transcript.extend(chunk)
                    pending.extend(chunk)
                    if (
                        prompt
                        and prompt[0].encode() in pending
                        and pending.rstrip().endswith(b":")
                    ):
                        os.write(terminal, prompt[1].encode() + b"\n")
                        pending.clear()
                        prompt = next(prompts, None)
                else:
                    self.fail("Installer did not complete the terminal dialogue")
            finally:
                os.close(terminal)
                _, result = os.waitpid(pid, 0)
            self.assertIsNone(prompt)
            self.assertEqual(result, 0)
            self.assertIn(b"Cancelled.", transcript)
            self.assertIn(b"Redis: bundled", transcript)
            self.assertIn(b"Example Person", transcript)
            self.assertNotIn(b"Compose project name", transcript)
            self.assertNotIn(b"private-test-value", transcript)
            self.assertFalse(target.exists())

    def test_checkout_is_readable_by_container_and_settings_stay_private(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo = root / "repository"
            subprocess.run(["git", "init", "-q", "-b", "develop", repo], check=True)
            (repo / "deploy").mkdir()
            (repo / "deploy/install-main.sh").touch()
            subprocess.run(["git", "add", "deploy"], cwd=repo, check=True)
            subprocess.run(
                [
                    "git",
                    "-c",
                    "user.name=Installer test",
                    "-c",
                    "user.email=test@example.org",
                    "commit",
                    "-qm",
                    "test fixture",
                ],
                cwd=repo,
                check=True,
            )
            target = root / "instance"
            target.mkdir(mode=0o700)
            original = os.umask(0o077)
            try:
                with patch.dict(os.environ, MP_CRM_SOURCE_REPOSITORY=str(repo)):
                    installer.clone_source(target, "develop")
                installer.write_env(target, {"EXAMPLE": "value"})
            finally:
                os.umask(original)
            self.assertEqual(target.stat().st_mode & 0o777, 0o700)
            self.assertEqual((target / ".env").stat().st_mode & 0o777, 0o600)
            self.assertEqual(
                (target / "deploy/install-main.sh").stat().st_mode & 0o444, 0o444
            )

    def test_service_defaults_and_external_cache_isolation(self):
        from unittest.mock import patch

        def configure(**answers):
            def ask(label, default="", choices=(), **kwargs):
                return answers.get(label, default)

            env, options = {}, []
            with patch.object(installer, "ask", ask):
                installer.dependencies(env, options)
                self.assertEqual(installer.storage(env), "local")
            return env, options

        env, options = configure()
        self.assertIn("--cache", options)
        self.assertEqual(env["MP_CRM_CACHE_REDIS_URL"], "redis://redis:6379/0")
        self.assertEqual(env["MP_CRM_CACHE_NAMESPACE"], "")
        self.assertFalse(any(key.startswith("MP_CRM_S3_") for key in env))
        passwords = [v for k, v in env.items() if k.endswith("PASSWORD")]
        self.assertEqual(len(set(passwords)), 3)
        self.assertTrue(all(passwords))

        custom, _ = configure(**{
            "Customize database and cache settings?": "yes", "PostgreSQL port": "5543",
            "Database name": "crm_trial", "Database owner password (Enter to generate)": "test-owner",
            "Redis port": "6381", "Redis namespace (optional)": "trial",
        })
        self.assertEqual(custom["MP_CRM_DATABASE_PORT"], "5543")
        self.assertEqual(custom["POSTGRES_DB"], "crm_trial")
        self.assertEqual(custom["POSTGRES_PASSWORD"], "test-owner")
        self.assertEqual(custom["MP_CRM_CACHE_REDIS_URL"], "redis://redis:6381/0")
        self.assertEqual(custom["MP_CRM_CACHE_NAMESPACE"], "trial")

        external = {"Redis": "external", "Redis URL (hidden)": "rediss://cache.example.org/1"}
        first, options = configure(**external)
        second, _ = configure(**external)
        self.assertNotIn("--cache", options)
        self.assertNotEqual(first["MP_CRM_CACHE_NAMESPACE"], second["MP_CRM_CACHE_NAMESPACE"])

    def test_external_service_url_contract(self):
        self.assertTrue(installer.valid_redis_url("rediss://user:p%40ss@cache.local/1"))
        self.assertFalse(installer.valid_redis_url("redis://cache.local/abc"))
        self.assertFalse(installer.valid_redis_url("redis://cache.local:0"))
        self.assertFalse(installer.valid_s3_endpoint("https://user:pass@storage.local"))
        self.assertFalse(installer.valid_s3_endpoint("https://storage.local?secret"))
        self.assertTrue(
            installer.valid_s3_endpoint("https://storage.local:9443/objects")
        )

    def test_competing_project_lock(self):
        with installer.project_lock("installer-contract"):
            with self.assertRaisesRegex(ValueError, "Another installation"):
                with installer.project_lock("installer-contract"):
                    self.fail("Concurrent installation was admitted")


if __name__ == "__main__":
    unittest.main()
