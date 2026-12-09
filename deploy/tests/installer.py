"""Public pipe/terminal contract and private configuration encoding."""

import importlib
import sys
import os
from pathlib import Path
import pty
import runpy
import select
import shlex
import subprocess
import tempfile
import time
import unittest

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))
installer = importlib.import_module("install")


class InstallTests(unittest.TestCase):
    def test_external_services_on_real_postgres_and_redis(self):
        import io
        import json
        import secrets
        import shutil
        from unittest.mock import patch
        from urllib.parse import quote

        suffix = secrets.token_hex(6)
        project = "mp-crm-preflight-" + suffix
        admin = installer.DatabaseAdministrator("fixture_admin", secrets.token_urlsafe(24))
        redis_password = secrets.token_urlsafe(24) + ":/@#$"
        terminal = io.StringIO()
        isolated_environment = {
            key: value for key, value in os.environ.items()
            if not key.startswith(("MP_CRM_", "BOOTSTRAP_ADMIN_", "POSTGRES_", "WEB_", "COMPOSE_"))
        }
        isolated_environment["INSTALL_LANGUAGE"] = "en"
        with patch.dict(os.environ, isolated_environment, clear=True), tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "deploy").mkdir()
            shutil.copyfile(DEPLOY / "crm.sh", root / "deploy/crm.sh")
            for name in ("compose.yaml", "compose.external-postgres.yaml", "compose.external-data.yaml"):
                shutil.copyfile(DEPLOY.parent / name, root / name)
            (root / ".crm-options").write_text("--external-postgres\n--external-data-network\n")
            env = {
                "COMPOSE_PROJECT_NAME": project,
                "MP_CRM_IMAGE": "mp-crm-preflight-no-application",
                "MP_CRM_IMAGE_TAG": suffix,
                "MP_CRM_EXTERNAL_NETWORK": project + "-external",
                "DB_HOST": "external-postgres",
                "DB_PORT": "5432", "MP_CRM_DATABASE_SSLMODE": "disable",
                "DB_NAME": "crm_" + suffix, "DB_USER": "owner_" + suffix,
                "DB_PASSWORD": secrets.token_urlsafe(24),
                "MP_CRM_URL": "https://localhost:3443",
                "MP_CRM_CACHE_REDIS_URL": "redis://:" + quote(redis_password, safe="") + "@external-redis:6379/0",
            }
            installer.write_env(root, env)
            fixture_env = root / "fixture.env"
            descriptor = os.open(fixture_env, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(descriptor, "w") as output:
                output.write(
                    "POSTGRES_USER=" + admin.username + "\nPOSTGRES_PASSWORD=" + admin.password
                    + "\nPOSTGRES_DB=postgres\nPOSTGRES_INITDB_ARGS=--auth-host=scram-sha-256"
                    + "\nREDISCLI_AUTH=" + redis_password + "\n"
                )
            redis_config = root / "redis.conf"
            # The fixture directory is private; the container's Redis user must read this bind mount.
            descriptor = os.open(redis_config, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.fchmod(descriptor, 0o644)
            with os.fdopen(descriptor, "w") as output:
                output.write('save ""\nappendonly no\nrequirepass ' + json.dumps(redis_password) + "\n")
            crm = ["bash", root / "deploy/crm.sh", "compose"]
            configuration = json.loads(subprocess.check_output(
                crm + ["--profile", "cache", "--profile", "tools", "config", "--format", "json"],
                text=True,
            ))

            def docker(*arguments):
                return subprocess.run(
                    ["docker", *arguments], check=True, capture_output=True,
                    text=True, timeout=120,
                ).stdout.strip()

            containers = []
            network = None
            with (
                patch.object(installer, "TTY", terminal),
                installer.preflight_network(configuration),
            ):
                try:
                    network = docker("network", "create", env["MP_CRM_EXTERNAL_NETWORK"])
                    for service, alias, image, extra in (
                        ("postgres", "external-postgres", configuration["services"]["db-tools"]["image"], ["--tmpfs", "/var/lib/postgresql"]),
                        ("redis", "external-redis", configuration["services"]["redis"]["image"], ["--tmpfs", "/data", "--mount", f"type=bind,src={redis_config},dst=/etc/redis-fixture.conf,readonly"]),
                    ):
                        command = ["redis-server", "/etc/redis-fixture.conf"] if service == "redis" else []
                        containers.append(docker(
                            "run", "--detach", "--name", project + "-" + service,
                            "--network", network, "--network-alias", alias,
                            "--env-file", str(fixture_env), *extra, image, *command,
                        ))
                    for container, command in (
                        (containers[0], ["pg_isready", "-h", "127.0.0.1", "-U", admin.username, "-d", "postgres"]),
                        (containers[1], ["redis-cli", "--raw", "PING"]),
                    ):
                        deadline = time.monotonic() + 40
                        while time.monotonic() < deadline:
                            result = subprocess.run(["docker", "exec", container, *command], capture_output=True, timeout=10)
                            if result.returncode == 0 and (command[0] != "redis-cli" or result.stdout.strip() == b"PONG"):
                                break
                            time.sleep(0.25)
                        else:
                            self.fail("The isolated service fixture did not become ready")

                    def query(sql, database="postgres"):
                        return docker("exec", containers[0], "psql", "-X", "-w", "-qAt", "-U", admin.username, "-d", database, "-v", "ON_ERROR_STOP=1", "-c", sql)

                    def settings(**changes):
                        (root / ".env").unlink()
                        installer.write_env(root, env | changes)

                    absent = (
                        "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname='" + env["DB_NAME"]
                        + "') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname='" + env["DB_USER"] + "')"
                    )
                    with self.assertRaisesRegex(ValueError, "PostgreSQL check failed"):
                        installer.check_external_services(root)
                    self.assertEqual(query(absent), "f", "Preflight must not create a database or role")
                    query(f"CREATE ROLE {env['DB_USER']} LOGIN PASSWORD '{env['DB_PASSWORD']}'")
                    query(f"CREATE DATABASE {env['DB_NAME']} OWNER {env['DB_USER']}")
                    installer.check_external_services(root)
                    settings(DB_USER=admin.username, DB_PASSWORD=admin.password)
                    installer.check_external_services(root)
                    settings(DB_HOST="missing-postgres.invalid")
                    with self.assertRaisesRegex(ValueError, "hostname does not resolve") as failure:
                        installer.check_external_services(root)
                    self.assertNotIn(admin.password, str(failure.exception))
                    settings(MP_CRM_CACHE_REDIS_URL="redis://:wrong-password@external-redis:6379/0")
                    with self.assertRaisesRegex(ValueError, "Authentication failed"):
                        installer.check_external_services(root)
                    settings()
                    query(f"ALTER ROLE {env['DB_USER']} CREATEROLE")
                    installer.check_external_services(root)
                    query(f"ALTER DATABASE {env['DB_NAME']} OWNER TO {admin.username}")
                    with self.assertRaisesRegex(ValueError, "create schemas"):
                        installer.check_external_services(root)
                    query(f"GRANT CREATE ON DATABASE {env['DB_NAME']} TO {env['DB_USER']}")
                    query(f"GRANT USAGE, CREATE ON SCHEMA public TO {env['DB_USER']}", env["DB_NAME"])
                    installer.check_external_services(root)
                    for secret in (admin.password, redis_password, env["DB_PASSWORD"]):
                        self.assertNotIn(secret, terminal.getvalue())
                finally:
                    for container in reversed(containers):
                        subprocess.run(["docker", "rm", "--force", "--volumes", container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
                    if network:
                        subprocess.run(["docker", "network", "rm", network], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)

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

    def test_legacy_converter_reads_credentials_as_literal_dotenv_data(self):
        converter = runpy.run_path(str(DEPLOY / "legacy-convert.py"))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            values = {
                "DB_PASSWORD": 'fixture " \' # \\ $DB_PASSWORD $(touch unexpected)',
                "COMPOSE_FILE": "compose.yaml:compose.external-postgres.yaml",
                "REDIS_PASSWORD": "",
            }
            converter["write_private"](path / ".env", converter["render_env"](values))
            self.assertEqual(converter["dotenv"](path), values)
            self.assertEqual((path / ".env").stat().st_mode & 0o777, 0o600)
            self.assertFalse((path / "unexpected").exists())

    def test_legacy_converter_keeps_cache_active_with_db_tools(self):
        converter = runpy.run_path(str(DEPLOY / "legacy-convert.py"))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / ".env").write_text("COMPOSE_PROFILES=cache\n")
            (path / "compose.yaml").write_text(
                "services:\n"
                "  app:\n    image: test\n"
                "  redis:\n    image: redis\n    profiles: [cache]\n"
                "  db-tools:\n    image: postgres\n    profiles: [tools]\n"
            )
            command = converter["compose"](path)
            config = converter["effective_config"](command, path)
            self.assertEqual(set(config["services"]), {"app", "redis", "db-tools"})

    def test_write_env_groups_related_settings(self):
        settings = {
            "S3_BUCKET": "attachments",
            "MP_CRM_IMAGE": "mp-crm",
            "POSTGRES_DB": "crm",
            "REDIS_URL": "redis://redis:6379/0",
            "MP_CRM_IMAGE_TAG": "local",
            "MP_CRM_RUNTIME_DATABASE_USER": "runtime",
            "MP_CRM_CACHE_NAMESPACE": "development",
            "MP_CRM_PUBLISHER_DATABASE_USER": "publisher",
            "MP_CRM_URL": "http://localhost:3200",
            "MP_CRM_S3_REGION": "us-east-1",
            "DB_HOST": "postgres",
            "MP_CRM_REDIS_PORT": "6379",
            "MP_CRM_DATABASE_PORT": "5432",
            "CUSTOM_SETTING": 'quoted "value" and $literal',
        }
        expected = (
            'MP_CRM_IMAGE="mp-crm"\n'
            'MP_CRM_IMAGE_TAG="local"\n'
            'MP_CRM_URL="http://localhost:3200"\n'
            'CUSTOM_SETTING="quoted \\"value\\" and $$literal"\n\n'
            'POSTGRES_DB="crm"\n'
            'MP_CRM_RUNTIME_DATABASE_USER="runtime"\n'
            'MP_CRM_PUBLISHER_DATABASE_USER="publisher"\n'
            'DB_HOST="postgres"\n'
            'MP_CRM_DATABASE_PORT="5432"\n\n'
            'REDIS_URL="redis://redis:6379/0"\n'
            'MP_CRM_CACHE_NAMESPACE="development"\n'
            'MP_CRM_REDIS_PORT="6379"\n\n'
            'S3_BUCKET="attachments"\n'
            'MP_CRM_S3_REGION="us-east-1"\n'
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            installer.write_env(root, settings)
            path = root / ".env"
            self.assertEqual(path.read_text(), expected)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_write_env_omits_blank_lines_for_empty_groups(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            installer.write_env(root, {"S3_BUCKET": "attachments", "DB_HOST": "postgres"})
            self.assertEqual(
                (root / ".env").read_text(),
                'DB_HOST="postgres"\n\nS3_BUCKET="attachments"\n',
            )

    def test_piped_entry_uses_terminal_and_pins_modules(self):
        self.run_piped_source_wizard(empty_release_catalogue=False)

    def test_branch_arguments_fail_before_host_preparation(self):
        for entry in ("install-prod.sh", "install-dev.sh"):
            for arguments in (
                ["--branch"], ["--branch", ""], ["--branch", "--source"],
                ["--branch", "first", "--branch", "second"], ["--unknown"],
            ):
                with self.subTest(entry=entry, arguments=arguments):
                    result = subprocess.run(
                        ["bash", str(DEPLOY / entry), *arguments],
                        capture_output=True, text=True,
                    )
                    self.assertEqual(result.returncode, 2)

    def test_empty_release_catalogue_offers_source_build(self):
        self.run_piped_source_wizard(empty_release_catalogue=True)

    def test_piped_branch_selects_installer_and_skips_source_questions(self):
        self.run_piped_source_wizard(
            empty_release_catalogue=False, explicit_branch="feature/selected"
        )

    def run_piped_source_wizard(self, empty_release_catalogue, explicit_branch=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repository = root / "source"
            subprocess.run(["git", "init", "-q", "-b", "main", repository], check=True)
            subprocess.run(
                [
                    "git",
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.org",
                    "commit",
                    "-qm",
                    "fixture",
                    "--allow-empty",
                ],
                cwd=repository,
                check=True,
            )
            subprocess.run(
                ["git", "branch", "feature/example"], cwd=repository, check=True
            )
            # feature/example stays at the incompatible commit. The installer
            # marker makes the next commit on main a compatible source tree.
            (repository / "deploy").mkdir()
            (repository / "deploy/install-main.sh").touch()
            subprocess.run(["git", "add", "deploy"], cwd=repository, check=True)
            subprocess.run(
                [
                    "git",
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.org",
                    "commit",
                    "-qm",
                    "add installer",
                ],
                cwd=repository,
                check=True,
            )
            revision = subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=repository, text=True
            ).strip()
            if explicit_branch:
                subprocess.run(
                    ["git", "branch", explicit_branch], cwd=repository, check=True
                )
            # Only replace network transfer and preflight. Run the actual public
            # entry, pinned loader, dialogue, secret reads and cancellation path.
            curl = root / "curl"
            curl.write_text(r"""#!/usr/bin/env bash
set -eu
dest=/dev/stdout
for ((i=1;i<=$#;i++)); do
  case ${!i} in
    https://*) url=${!i} ;;
    -o) ((i+=1)); dest=${!i} ;;
  esac
done
case $url in
  */commits/main)
    [[ -z $EXPECTED_BRANCH ]] || exit 92
    echo "$REVISION" ;;
  */commits/refs%2Fheads%2Ffeature%2Fselected)
    [[ $EXPECTED_BRANCH == feature/selected ]] || exit 93
    echo "$REVISION" ;;
  */releases\?*) echo '[]' ;;
  */main/deploy/install-main.sh)
    [[ -z $EXPECTED_BRANCH ]] || exit 94
    cat "$REAL_DEPLOY/install-main.sh" ;;
  *"/$REVISION/deploy/install-host.sh")
    cat "$REAL_DEPLOY/install-host.sh" > "$dest"
    echo 'host_prepare() { :; }; host_run() { "$@"; }; host_check_project() { :; }; host_check_port() { :; }' >> "$dest" ;;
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
                    "TERM": "xterm-256color",
                    "TMPDIR": str(root),
                    "MP_CRM_SOURCE_REPOSITORY": str(repository),
                    "REVISION": revision,
                    "EXPECTED_BRANCH": explicit_branch or "",
                    "REAL_DEPLOY": str(DEPLOY),
                }
                env.pop("MP_CRM_INSTALLER_DIR", None)
                env.pop("MP_CRM_INSTALLER_REF", None)
                env.pop("MP_CRM_INSTALLER_REVISION", None)
                os.chdir(root)
                os.execve(
                    "/bin/bash",
                    [
                        "bash",
                        "-c",
                        "/usr/bin/curl -fsSL "
                        + shlex.quote((DEPLOY / "install-prod.sh").as_uri())
                        + " | bash"
                        + (
                            " -s -- --branch " + shlex.quote(explicit_branch)
                            if explicit_branch else ""
                        ),
                    ],
                    env,
                )
            prompts = iter(
                [
                    ("English", ""),
                    ("Installation directory", str(target)),
                    *([] if explicit_branch else [(
                        "Installation source",
                        "" if empty_release_catalogue else "\x1b[B",
                    ),
                    *(
                        [("Build production from source instead?", "\x1b[A")]
                        if empty_release_catalogue
                        else []
                    ),
                    ("feature/example", "\x1b[B"),
                    *(
                        [
                            ("Source branch or tag", "3"),
                            ("Enter a branch name or tag", "unavailable-branch"),
                        ]
                        if empty_release_catalogue
                        else []
                    ),
                    ("Source branch or tag", "")]),
                    ("Public URL", ""),
                    ("Reverse proxy", ""),
                    ("PostgreSQL", ""),
                    ("Redis", ""),
                    ("Connect external S3", "\x1b[A"),
                    ("S3 endpoint", "https://objects.example.org"),
                    ("Private bucket", "installer-check"),
                    ("Region", ""),
                    ("S3 access key", "example-access-credential"),
                    ("S3 secret key", "example-secret-credential"),
                    ("S3 session token", "example-session-credential"),
                    ("Administrator email", "tester@example.org"),
                    ("Login (", "tester.name"),
                    ("Display name", "Example Person"),
                    ("Administrator password", "short"),
                    ("Administrator password", "private-test-value"),
                    ("Confirm password", "private-test-value"),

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
            self.assertEqual(
                transcript.count(b"Source branch or tag"),
                0 if explicit_branch else 3 if empty_release_catalogue else 2,
            )
            if empty_release_catalogue:
                self.assertLess(
                    transcript.index(b"unavailable-branch is unavailable"),
                    transcript.index(b"Public URL"),
                )
            if explicit_branch:
                self.assertNotIn(b"Installation source", transcript)
                self.assertNotIn(b"predates interactive installation", transcript)
            else:
                self.assertLess(
                    transcript.index(b"predates interactive installation"),
                    transcript.index(b"Public URL"),
                )
            self.assertIn(
                ("Branch: " + (explicit_branch or "main") + "\r\nBrowser address:").encode(),
                transcript,
            )
            self.assertIn(b"> 1) yes", transcript.split(b"Install and start?")[-1])
            self.assertIn(b"Redis: bundled", transcript)
            self.assertIn(b"Example Person", transcript)
            self.assertNotIn(b"Compose project name", transcript)
            self.assertIn(
                b"S3 target: https://objects.example.org, bucket installer-check, region us-east-1",
                transcript,
            )
            for private in (
                b"private-test-value",
                b"example-access-credential",
                b"example-secret-credential",
                b"example-session-credential",
            ):
                self.assertNotIn(private, transcript)
            self.assertFalse(target.exists())
            locks = root / f"mp-crm-install-{os.getuid()}"
            self.assertEqual(set(root.iterdir()), {repository, curl, locks})
            self.assertEqual(locks.stat().st_mode & 0o777, 0o700)
            self.assertEqual((locks / "mp-crm").read_text(), "")

    def test_explicit_development_branch_pins_source_without_version_menu(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            repository = base / "repository"
            branch = "feature/selected"
            subprocess.run(
                ["git", "init", "-q", "-b", branch, repository], check=True
            )
            (repository / "deploy").mkdir()
            (repository / "deploy/install-main.sh").touch()
            subprocess.run(["git", "add", "deploy"], cwd=repository, check=True)
            commit = [
                "git", "-c", "user.name=Test", "-c", "user.email=test@example.org",
                "commit", "-qm",
            ]
            subprocess.run(commit + ["first"], cwd=repository, check=True)
            revision = subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=repository, text=True
            ).strip()
            subprocess.run(
                commit + ["branch advanced", "--allow-empty"],
                cwd=repository, check=True,
            )
            target, stage = base / "instance", base / "stage"
            stage.mkdir(mode=0o700)
            with (
                patch.dict(os.environ, MP_CRM_SOURCE_REPOSITORY=str(repository)),
                patch.object(installer, "choose_version") as choose_version,
                patch.object(installer, "source_version") as source_version,
                patch.object(installer, "prepare_development_tools"),
                patch.object(installer, "ask", return_value="no") as ask,
                patch.object(installer, "development_prepared"),
                patch.object(installer, "start") as start,
            ):
                installer.configure_new(
                    target, stage, "dev", branch=branch, source_revision=revision
                )
                choose_version.assert_not_called()
                source_version.assert_not_called()
                self.assertEqual(ask.call_args.args[0], "Configure a development instance?")
                start.assert_not_called()
            self.assertEqual(
                subprocess.check_output(
                    ["git", "rev-parse", "HEAD"], cwd=target, text=True
                ).strip(),
                revision,
            )
            self.assertEqual(
                subprocess.check_output(
                    ["git", "symbolic-ref", "HEAD"], cwd=target, text=True
                ).strip(),
                "refs/heads/" + branch,
            )

    def test_install_uses_reviewed_checkout_and_keeps_settings_private(self):
        from contextlib import nullcontext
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

            def answers(label, default="", *_args, **_kwargs):
                if label == "Development source":
                    return "clone"
                if label == "Installation directory":
                    return str(target)
                if label == "Administrator email":
                    return "tester@example.org"
                return default

            def configure_network(env, _options, _mode):
                # Simulate the upstream disappearing while the operator configures
                # the instance. Confirming must use the already validated commit.
                repo.rename(root / "offline")
                env["MP_CRM_AUTH_WEB_ORIGIN"] = "http://localhost:3200"

            original = os.umask(0o077)
            try:
                with (
                    patch.dict(os.environ, MP_CRM_SOURCE_REPOSITORY=str(repo)),
                    patch.object(
                        installer,
                        "choose_version",
                        return_value=("refs/heads/develop", None),
                    ),
                    patch.object(installer, "network", configure_network),
                    patch.object(installer, "ask", side_effect=answers),
                    patch.object(installer, "say"),
                    patch.object(
                        installer,
                        "free_project",
                        return_value=nullcontext("installer-test"),
                    ),
                    patch.object(installer, "prepare_development_tools") as tools,
                    patch.object(installer, "start") as start,
                ):
                    installer.install("dev")
                    tools.assert_called_once()
                    start.assert_not_called()
            finally:
                os.umask(original)
            self.assertEqual(target.stat().st_mode & 0o777, 0o700)
            self.assertEqual((target / ".env").stat().st_mode & 0o777, 0o600)
            self.assertEqual(
                (target / "deploy/install-main.sh").stat().st_mode & 0o444, 0o444
            )



    def test_external_preflight_precedes_images_and_configuration_publication(self):
        import json
        from types import SimpleNamespace
        from unittest.mock import patch

        for mode, existing in (("source", False), ("prod", False), ("dev", False), ("dev", True)):
            for fail in (True, False):
                with self.subTest(mode=mode, existing=existing, fail=fail), tempfile.TemporaryDirectory() as directory:
                    root, stage = Path(directory) / "instance", Path(directory) / "stage"
                    stage.mkdir(mode=0o700)
                    source = root if existing else stage
                    (source / "deploy").mkdir(parents=True)
                    (source / "deploy/crm.sh").touch()
                    (stage / "package.json").write_text('{"version":"0.1.0-alpha.1"}')
                    if existing:
                        (root / "source.txt").write_text("uncommitted source")
                    credentials = installer.Administrator(
                        "tester@example.org", "tester.name", "Test Administrator",
                        "example-chosen-password", False,
                    )
                    database_admin = SimpleNamespace(username="cluster-setup", password="private-cluster-password")
                    options = ["--external-postgres", "--external-data-network"]
                    if mode == "dev":
                        options.append("--development")
                    env = {
                        "COMPOSE_PROJECT_NAME": "mp-crm-test",
                        "MP_CRM_DATABASE_HOST": "postgres",
                        "MP_CRM_DATABASE_PORT": "5432",
                        "POSTGRES_PASSWORD": "generated-owner-password",
                        "MP_CRM_AUTH_WEB_ORIGIN": "https://crm.example.org",
                    }
                    events = []

                    def check(check_root, administrator, **kwargs):
                        events.append("check")
                        self.assertEqual(check_root, source)
                        self.assertIs(administrator, database_admin)
                        self.assertEqual(kwargs, {"env_file": stage / ".env", "options": options} if existing else {})
                        self.assertTrue((source / "deploy/crm.sh").is_file())
                        self.assertEqual((stage / ".crm-options").read_text().splitlines(), options)
                        self.assertEqual((stage / ".env").stat().st_mode & 0o777, 0o600)
                        state = json.loads(installer.state_file(stage).read_text())
                        self.assertEqual((state["phase"], state["mode"]), ("provision", mode))
                        if fail:
                            raise ValueError("External service is unavailable")

                    def command(args, **kwargs):
                        if args[:2] == ["docker", "build"]:
                            events.append("build")
                        elif "link-release" in args:
                            events.append("link")
                        elif args[:2] != ["git", "tag"]:
                            raise AssertionError("Unexpected preparation command")
                        return ""

                    def release_fixture(*args):
                        events.append("release")
                        (args[-1] / "compose.yaml").write_text("services: {}\n")
                        return "image@sha256:test"

                    with (
                        patch.object(installer, "check_external_services", side_effect=check),
                        patch.object(installer, "release", side_effect=release_fixture),
                        patch.object(installer, "run", side_effect=command),
                        patch.object(installer, "acquire_image", side_effect=lambda *args: events.append("pull")),
                        patch.object(installer, "publish_tree", side_effect=lambda *args: events.append("publish")),
                        patch.object(installer, "publish_local_configuration", side_effect=lambda *args: events.append("publish-local")),
                        patch.object(installer, "provision_database", side_effect=lambda *args: events.append("provision")) as provision,
                        patch.object(installer, "start", side_effect=lambda *args, **kwargs: events.append("start")) as start,
                        patch.object(installer, "development_prepared", side_effect=lambda *args: events.append("prepared")),
                    ):
                        arguments = (root, stage, "mp-crm-test", mode, "0.1.0-alpha.1", "a" * 40, None, options, env, credentials)
                        if fail:
                            with self.assertRaisesRegex(ValueError, "External service is unavailable"):
                                installer.prepare(*arguments, existing=existing, database_admin=database_admin)
                            expected = ["release", "link", "check"] if mode == "prod" else ["check"]
                        else:
                            installer.prepare(*arguments, existing=existing, database_admin=database_admin)
                            expected = {
                                "source": ["check", "build", "publish", "start"],
                                "prod": ["release", "link", "check", "pull", "publish", "start"],
                                "dev": ["check", "publish-local" if existing else "publish", "provision", "prepared"],
                            }[mode]
                            if mode == "dev":
                                self.assertIs(provision.call_args.args[2], database_admin)
                                start.assert_not_called()
                            else:
                                self.assertIs(start.call_args.kwargs["database_admin"], database_admin)
                                self.assertIs(start.call_args.args[2], credentials)
                                provision.assert_not_called()
                        self.assertEqual(events, expected)
                    saved = (stage / ".env").read_text() + installer.state_file(stage).read_text()
                    self.assertNotIn(database_admin.username, saved)
                    self.assertNotIn(database_admin.password, saved)
                    self.assertNotIn(credentials.password, saved)
                    self.assertFalse(installer.pending_password(stage).exists())
                    self.assertFalse((root / ".env").exists())
                    if existing:
                        self.assertEqual((root / "source.txt").read_text(), "uncommitted source")

    def test_single_owner_installer_uses_web_setup_and_grouped_environment(self):
        import json
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "instance"
            stage = Path(directory) / "stage"
            stage.mkdir(mode=0o700)
            (stage / "compose.yaml").write_text("# mp-crm-install --transition\n")

            def network(env, options, mode):
                env["MP_CRM_AUTH_WEB_ORIGIN"] = "http://localhost:3200"

            def dependencies(env, options, *, single_owner):
                self.assertTrue(single_owner)
                env.update(DB_NAME="crm", DB_USER="crm_owner", DB_PASSWORD="fixture-only")
                options.append("--cache")
                return "bundled", "bundled", None

            with (
                patch.object(installer, "network", side_effect=network),
                patch.object(installer, "dependencies", side_effect=dependencies),
                patch.object(installer, "account") as account,
                patch.object(installer, "storage", return_value="local"),
                patch.object(installer, "ask", return_value="yes"),
                patch.object(installer, "say"),
                patch.object(installer, "development_prepared"),
            ):
                installer.configure_project(root, stage, "dev", "main", "a" * 40, None, "mp-crm-dev-test")
                account.assert_not_called()

            groups = (root / ".env").read_text().split("\n\n")
            keys = [{line.partition("=")[0] for line in group.splitlines()} for group in groups]
            self.assertEqual(len(keys), 4)
            self.assertTrue({"MP_CRM_IMAGE", "MP_CRM_IMAGE_TAG", "MP_CRM_URL", "COMPOSE_FILE", "COMPOSE_PROFILES"} <= keys[0])
            self.assertEqual(keys[1], {"DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"})
            self.assertEqual(keys[2], {"REDIS_HOST", "REDIS_PORT", "REDIS_PASSWORD"})
            self.assertEqual(keys[3], {"S3_ENDPOINT", "S3_BUCKET", "S3_REGION", "S3_ACCESS_KEY", "S3_SECRET_KEY"})
            state = json.loads(installer.state_file(root).read_text())
            self.assertTrue(state["web_setup"])
            self.assertEqual(state["phase"], "start")
            self.assertNotIn("email", state)
            self.assertFalse(installer.pending_password(root).exists())

    def test_proxy_alias_uses_the_project_reserved_through_confirmation(self):
        from contextlib import contextmanager
        from unittest.mock import patch

        for confirm in ("no", "yes"):
            with self.subTest(confirm=confirm), tempfile.TemporaryDirectory() as directory:
                root, stage = Path(directory) / "instance", Path(directory) / "stage"
                active, messages = [], []
                credentials = installer.Administrator(
                    "tester@example.org", "tester.name", "Test Administrator", "example-chosen-password", False,
                )

                @contextmanager
                def lock(project):
                    self.assertEqual(active, [])
                    active.append(project)
                    try:
                        yield
                    finally:
                        self.assertEqual(active.pop(), project)

                def answer(label, default="", choices=(), **kwargs):
                    self.assertEqual(active, ["mp-crm-2"])
                    if label == "Install and start?":
                        self.assertIn("External proxy target: http://mp-crm-2-web:3200", messages)
                    return {
                        "Public URL": "https://crm.example.org",
                        "Reverse proxy": "external", "Reverse proxy location": "docker",
                        "Install and start?": confirm,
                    }.get(label, default)

                def prepare(*args, **kwargs):
                    self.assertEqual(active, ["mp-crm-2"])
                    env = args[8]
                    self.assertEqual(args[2], "mp-crm-2")
                    self.assertEqual(env["COMPOSE_PROJECT_NAME"], "mp-crm-2")
                    self.assertEqual(env["MP_CRM_WEB_PROXY_ALIAS"], "mp-crm-2-web")
                    self.assertEqual(kwargs["upstream"], "http://mp-crm-2-web:3200")

                with (
                    patch.dict(os.environ, {"INSTALL_LANGUAGE": "en"}),
                    patch.object(installer, "project_lock", lock),
                    patch.object(installer, "host_available", side_effect=[False, True]),
                    patch.object(installer, "ask", answer),
                    patch.object(installer, "say", side_effect=messages.append),
                    patch.object(installer, "dependencies", return_value=("bundled", "disabled", None)),
                    patch.object(installer, "storage", return_value="disk"),
                    patch.object(installer, "account", return_value=credentials),
                    patch.object(installer, "prepare", side_effect=prepare) as prepared,
                ):
                    installer.configure_instance(root, stage, "source", "refs/heads/example", "a" * 40, None)
                    self.assertEqual(prepared.call_count, int(confirm == "yes"))
                self.assertEqual(active, [])


    def test_service_defaults_and_external_cache_isolation(self):
        from unittest.mock import patch

        def configure(answers=None, initial_options=None):
            answers = answers or {}

            def ask(label, default="", choices=(), **kwargs):
                return answers.get(label, default)

            env = {}
            options = list(initial_options or [])

            with (
                patch.object(installer, "ask", ask),
                patch.object(
                    installer, "choose_network",
                    return_value="shared-services",
                ) as menu,
            ):
                installer.dependencies(env, options)

            return env, options, menu.call_count

        env, options, count = configure()
        self.assertIn("--cache", options)
        self.assertEqual(count, 0)
        self.assertNotIn("MP_CRM_EXTERNAL_NETWORK", env)

        passwords = [
            value for key, value in env.items()
            if key.endswith("PASSWORD")
        ]
        self.assertEqual(len(set(passwords)), 3)

        answers = {
            "PostgreSQL": "external",
            "Redis": "external",
            "Redis password (Enter if none)": "test:password",
        }

        first, options, count = configure(
            answers, ["--external-proxy-network"]
        )

        second, _, _ = configure(answers)

        self.assertEqual(count, 1)
        self.assertIn("--external-data-network", options)
        self.assertIn("--external-postgres", options)
        self.assertNotIn("--cache", options)
        self.assertEqual(
            first["MP_CRM_EXTERNAL_NETWORK"], "shared-services"
        )
        self.assertEqual(first["MP_CRM_DATABASE_SSLMODE"], "disable")
        self.assertEqual(
            first["MP_CRM_CACHE_REDIS_URL"],
            "redis://:test%3Apassword@redis:6379/0",
        )
        self.assertNotEqual(first["POSTGRES_DB"], second["POSTGRES_DB"])
        self.assertNotEqual(first["POSTGRES_USER"], second["POSTGRES_USER"])
        self.assertNotEqual(
            first["MP_CRM_CACHE_NAMESPACE"],
            second["MP_CRM_CACHE_NAMESPACE"],
        )

        env, options, count = configure({
            "PostgreSQL": "external",
            "PostgreSQL location": "host",
            "Redis": "external",
            "Redis location": "host",
        })
        self.assertEqual(count, 0)
        self.assertNotIn("--external-data-network", options)
        self.assertEqual(
            env["MP_CRM_DATABASE_HOST"], "host.docker.internal"
        )

        env, options, count = configure({"Redis": "external"})
        self.assertEqual(count, 1)
        self.assertIn("--external-data-network", options)

        env, options, count = configure(
            {}, ["--external-proxy-network"]
        )
        self.assertEqual(count, 1)
        self.assertNotIn("--external-data-network", options)

        env, options, count = configure({"Redis": "disabled"})
        self.assertEqual(count, 0)
        self.assertNotIn("--cache", options)


    def capture_access_terminal(self, action):
        import traceback
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            standard_output = root / "stdout"
            standard_error = root / "stderr"
            sys.stdout.flush()
            sys.stderr.flush()
            pid, terminal = pty.fork()
            if pid == 0:
                with standard_output.open("w") as out, standard_error.open("w") as err:
                    os.dup2(out.fileno(), 1)
                    os.dup2(err.fileno(), 2)
                    try:
                        # A redirected general message stream must not receive secrets.
                        with patch.object(installer, "TTY", sys.stdout):
                            action()
                        sys.stdout.flush()
                        sys.stderr.flush()
                    except BaseException:
                        traceback.print_exc()
                        sys.stderr.flush()
                        os._exit(1)
                os._exit(0)
            transcript = bytearray()
            try:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    if not select.select([terminal], [], [], 0.1)[0]:
                        continue
                    try:
                        chunk = os.read(terminal, 8192)
                    except OSError:
                        break
                    if not chunk:
                        break
                    transcript.extend(chunk)
                else:
                    os.kill(pid, 9)
                    self.fail("Access table did not finish writing to the terminal")
            finally:
                os.close(terminal)
                _, status = os.waitpid(pid, 0)
            output = standard_output.read_text()
            error = standard_error.read_text()
            self.assertEqual(os.waitstatus_to_exitcode(status), 0, error)
            return transcript.decode(), output, error

    def test_interrupted_password_delivery(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = {
                "mode": "source", "phase": "verify", "email": "tester@example.org",
                "username": "tester.name", "display_name": "Test Administrator",
            }
            installer.store_state(root, state)
            pending = installer.pending_password(root)
            pending.write_text("example-generated-password")

            def resume():
                with (
                    patch.object(installer, "run"),
                    patch.object(
                        installer, "installed_settings",
                        return_value=("project", "https://localhost", "cookie"),
                    ),
                    patch.object(installer, "caddy_trust"),
                    patch.object(
                        installer, "ready", side_effect=[ValueError("offline"), None, None]
                    ),
                ):
                    with self.assertRaisesRegex(ValueError, "offline"):
                        installer.start(root, state)
                    self.assertTrue(pending.is_file())
                    installer.start(root, state)
                    installer.start(root, state)

            terminal, output, error = self.capture_access_terminal(resume)
            self.assertFalse(pending.exists())
            self.assertEqual(terminal.count("example-generated-password"), 1)
            self.assertIn("IT WILL NOT BE SHOWN AGAIN", terminal)
            self.assertIn("https://localhost", terminal)
            self.assertIn("tester.name", terminal)
            self.assertIn("tester@example.org", terminal)
            self.assertNotIn("example-generated-password", output + error)

    def test_manual_password_table_bypasses_redirected_output(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = {
                "email": "tester@example.org", "username": "tester.name",
                "display_name": "Test Administrator",
                "proxy_upstream": "http://mp-crm-test:3200",
            }

            def display():
                write = os.write
                # POSIX writes may return fewer bytes than requested.
                with patch.object(installer.os, "write", side_effect=lambda fd, data: write(fd, data[:7])):
                    installer.show_access(root, "https://crm.example.org", state, "example-chosen-password")

            terminal, output, error = self.capture_access_terminal(display)
            self.assertEqual(output, "")
            self.assertEqual(error, "")
            self.assertIn("example-chosen-password", terminal)
            self.assertIn("https://crm.example.org", terminal)
            self.assertIn("http://mp-crm-test:3200", terminal)
            self.assertIn("tester.name", terminal)
            self.assertEqual(list(root.iterdir()), [])

    def test_manual_password_is_delivered_after_initialization(self):
        import json
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = {
                "mode": "source", "phase": "initialize", "email": "tester@example.org",
                "username": "tester.name", "display_name": "Test Administrator",
            }
            credentials = installer.Administrator(
                state["email"], state["username"], state["display_name"],
                "example-chosen-password", False,
            )

            def initialize():
                with (
                    patch.object(installer, "run") as run,
                    patch.object(
                        installer, "installed_settings",
                        return_value=("project", "https://localhost", "cookie"),
                    ),
                    patch.object(installer, "caddy_trust"),
                    patch.object(installer, "ready"),
                ):
                    installer.start(root, state, credentials)
                    self.assertEqual(run.call_args_list[0].kwargs["data"], credentials.password + "\n")

            terminal, output, error = self.capture_access_terminal(initialize)
            self.assertEqual(terminal.count("example-chosen-password"), 1)
            self.assertIn("tester.name", terminal)
            self.assertNotIn("example-chosen-password", output + error)
            self.assertFalse(installer.pending_password(root).exists())
            stored = installer.state_file(root).read_text()
            self.assertNotIn("example-chosen-password", stored)
            self.assertEqual(json.loads(stored)["username"], "tester.name")

    def test_password_delivery_requires_a_terminal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            installer.store_state(root, {"phase": "ready"})
            pending = installer.pending_password(root)
            pending.write_text("example-generated-password")
            result = subprocess.run(
                [sys.executable, "-c", "\n".join([
                    "import sys",
                    "from pathlib import Path",
                    "sys.path.insert(0, sys.argv[1])",
                    "import install",
                    "try:",
                    "    install.show_access(Path(sys.argv[2]), 'https://localhost', {})",
                    "except ValueError:",
                    "    sys.exit(7)",
                ]), str(DEPLOY), str(root)],
                start_new_session=True, capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 7)
            self.assertEqual(result.stdout, "")
            self.assertEqual(result.stderr, "")
            self.assertEqual(pending.read_text(), "example-generated-password")

    def test_failed_terminal_write_keeps_pending_password(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            installer.store_state(root, {"phase": "ready"})
            pending = installer.pending_password(root)
            pending.write_text("example-generated-password")

            def display():
                with patch.object(installer.os, "write", side_effect=OSError("Disconnected")):
                    with self.assertRaisesRegex(ValueError, "Cannot display CRM access"):
                        installer.show_access(root, "https://localhost", {})
                self.assertEqual(pending.read_text(), "example-generated-password")
                installer.show_access(root, "https://localhost", {})

            terminal, output, error = self.capture_access_terminal(display)
            self.assertFalse(pending.exists())
            self.assertEqual(terminal.count("example-generated-password"), 1)
            self.assertEqual(output, "")
            self.assertEqual(error, "")

    def test_rejected_bootstrap_email_can_be_corrected_after_a_failed_start(self):
        import json
        from unittest.mock import patch

        for mode in ("prod", "dev"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                state = {
                    "phase": "initialize",
                    "mode": mode,
                    "email": "admin@ci.test",
                    "username": "administrator",
                    "display_name": "Administrator",
                }
                installer.store_state(root, state)
                password = "disposable-passphrase"
                credentials = installer.Administrator(
                    state["email"], state["username"], state["display_name"], password, False
                )
                if mode == "dev":
                    installer.pending_password(root).write_text(password)
                attempts = []
                prompts = []

                def answer(label, **_kwargs):
                    prompts.append(label)
                    if label == "Administrator email":
                        return "  Operator@Example.ORG "
                    if label == "CRM administrator password chosen during setup":
                        return password
                    raise AssertionError(f"Unexpected prompt {label}")

                def command(args, *, cwd, data=None):
                    self.assertEqual(root, cwd)
                    if args[2] != "initialize":
                        self.assertEqual(args[2:], ["check-services"])
                        return
                    email = args[3]
                    attempts.append(email)
                    self.assertEqual(args[4:], [state["username"], state["display_name"]])
                    self.assertEqual(data, password + "\n")
                    persisted = json.loads(installer.state_file(root).read_text())
                    self.assertEqual((persisted["phase"], persisted["email"]), ("initialize", email))
                    if email == "admin@ci.test":
                        raise subprocess.CalledProcessError(65, args)
                    if len(attempts) == 2:
                        # The corrected account was created, but the application did not start.
                        raise subprocess.CalledProcessError(1, args)

                with (
                    patch.object(installer, "ask", side_effect=answer),
                    patch.object(installer, "say"),
                    patch.object(installer, "run", side_effect=command),
                    patch.object(installer, "installed_settings", return_value=("project", "https://crm.example.org", "cookie")),
                    patch.object(installer, "caddy_trust"),
                    patch.object(installer, "ready"),
                    patch.object(installer, "show_access") as access,
                ):
                    with self.assertRaises(subprocess.CalledProcessError) as stopped:
                        installer.start(root, state, credentials if mode == "prod" else None)
                    self.assertEqual(stopped.exception.returncode, 1)
                    self.assertEqual(prompts, ["Administrator email"])
                    access.assert_not_called()
                    state = json.loads(installer.state_file(root).read_text())
                    installer.start(root, state)
                    access.assert_called_once_with(root, "https://crm.example.org", state, password)
                self.assertEqual(
                    attempts, ["admin@ci.test", "operator@example.org", "operator@example.org"]
                )
                if mode == "prod":
                    self.assertEqual(prompts[1:], ["CRM administrator password chosen during setup"])
                else:
                    self.assertEqual(prompts[1:], [])
                self.assertEqual((state["phase"], state["email"]), ("ready", "operator@example.org"))

    def test_domain(self):
        for domain in ("LocalHost", "crm.example.org"):
            self.assertTrue(installer.valid_domain(domain))
        for domain in (
            "127.0.0.1",
            "127.0.0.2",
            "site.localhost",
            "https://example.org",
        ):
            self.assertFalse(installer.valid_domain(domain))
    def test_administrator_email_prompt_requires_mailbox_parts(self):
        from io import StringIO
        from unittest.mock import patch

        output = StringIO()
        answers = StringIO("missing-at\n@missing-local.org\nuser@\n  Operator@CI.Test  \n")
        with patch.object(installer, "TTY", output), patch.object(installer, "ANSWERS", answers):
            self.assertEqual(installer.ask_administrator_email(), "operator@ci.test")
        self.assertEqual(output.getvalue().count("Invalid value. Please try again."), 3)

    def test_external_proxy_verification_can_finish_later_and_resume(self):
        import io
        import json
        from unittest.mock import patch

        for mode, command in (("source", "bash deploy/install-prod.sh"), ("dev", "pnpm dev")):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                root = Path(directory) / "CRM instance's directory"
                root.mkdir()
                state = {
                    "mode": mode, "phase": "verify",
                    "proxy_upstream": "http://mp-crm-web-0123456789ab:3200",
                }
                installer.store_state(root, state)
                pending = installer.pending_password(root)
                pending.write_text("example-generated-password")
                terminal = io.StringIO()
                events = []
                with (
                    patch.dict(os.environ, {"INSTALL_LANGUAGE": "en"}),
                    patch.object(installer, "provision_database"),
                    patch.object(installer, "run"),
                    patch.object(installer, "TTY", terminal),
                    patch.object(
                        installer, "installed_settings",
                        return_value=("project", "https://crm.example.org", "cookie"),
                    ),
                    patch.object(installer, "caddy_trust", return_value=None),
                    patch.object(installer, "choose", side_effect=["later", "check"]) as choose,
                    patch.object(installer, "ready", side_effect=lambda *args: events.append("ready")) as ready,
                    patch.object(installer, "show_access", side_effect=lambda *args: events.append("access")) as access,
                ):
                    installer.start(root, state)
                    self.assertEqual(state["phase"], "verify")
                    self.assertEqual(json.loads(installer.state_file(root).read_text()), state)
                    self.assertTrue(pending.is_file())
                    ready.assert_not_called()
                    access.assert_not_called()
                    self.assertIn(state["proxy_upstream"], terminal.getvalue())
                    resume = next(line for line in terminal.getvalue().splitlines() if line.startswith("cd "))
                    directory_command, start_command = resume.split(" && ", 1)
                    self.assertEqual(shlex.split(directory_command), ["cd", str(root)])
                    self.assertEqual(start_command, command)
                    self.assertNotIn("example-generated-password", terminal.getvalue())
                    self.assertEqual(choose.call_args.args[0], "Public URL verification")
                    self.assertEqual(choose.call_args.args[1], [
                        ("check", "Check public URL now"),
                        ("later", "Finish verification later"),
                    ])

                    installer.start(root, state)
                    self.assertEqual(events, ["ready", "access"])
                    ready.assert_called_once_with("https://crm.example.org", None, "cookie")
                    access.assert_called_once_with(root, "https://crm.example.org", state, None)
                    self.assertEqual(state["phase"], "ready")
                    self.assertEqual(state["proxy_upstream"], "http://mp-crm-web-0123456789ab:3200")

                    # An already verified instance does not ask about proxy setup again.
                    installer.start(root, state)
                    self.assertEqual(choose.call_count, 2)
                    self.assertEqual(events, ["ready", "access", "ready", "access"])

    def test_resume_uses_saved_phase_without_selecting_or_building_source(self):
        import io
        from contextlib import nullcontext
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", "-b", "feature/install", root], check=True)
            for phase in ("provision", "initialize", "verify", "ready"):
                for explicit in (False, True):
                    with self.subTest(phase=phase, explicit_branch=explicit):
                        state = {"mode": "source", "phase": phase}
                        installer.store_state(root, state)
                        question = (
                            "Start this instance and check its public URL?"
                            if phase == "ready"
                            else "Continue this installation from the saved step?"
                        )
                        questions = []

                        def answer(label, default="", choices=(), **kwargs):
                            questions.append(label)
                            if label == "Installation directory":
                                return str(root)
                            if label == question:
                                return "yes"
                            raise AssertionError("Unexpected setup question: " + label)

                        with (
                            patch.dict(os.environ, {"INSTALL_LANGUAGE": "en"}),
                            patch.object(installer, "ask", answer),
                            patch.object(installer, "TTY", io.StringIO()),
                            patch.object(
                                installer, "installed_settings",
                                return_value=("project", "https://crm.example.org", "cookie"),
                            ),
                            patch.object(installer, "project_lock", return_value=nullcontext()),
                            patch.object(installer, "start") as start,
                            patch.object(installer, "clone_source") as clone,
                            patch.object(installer, "prepare") as prepare,
                            patch.object(installer, "run", side_effect=AssertionError("Unexpected build or download")),
                        ):
                            arguments = ["prod", "feature/install", "a" * 40] if explicit else ["prod"]
                            installer.install(*arguments)
                            start.assert_called_once_with(root, state)
                            clone.assert_not_called()
                            prepare.assert_not_called()
                        self.assertEqual(questions, ["Installation directory", question])

    def test_external_proxy_modes(self):
        from unittest.mock import patch

        answers = {
            "Public protocol": "https",
            "Public URL": "https://crm.example.org/",
            "Reverse proxy": "external",
            "Reverse proxy location": "docker",
        }

        def answer(label, default="", choices=(), **kwargs):
            return answers.get(label, default)

        for mode, project in (("prod", "mp-crm"), ("source", "mp-crm-2"), ("dev", "mp-crm-dev-test")):
            with self.subTest(mode=mode):
                env, options = {"COMPOSE_PROJECT_NAME": project}, []

                with (
                    patch.object(installer, "ask", answer),
                    patch.object(
                        installer, "choose_network",
                        return_value="shared-services",
                    ) as menu,
                ):
                    upstream = installer.network(env, options, mode)
                    menu.assert_not_called()
                    installer.dependencies(env, options)
                    menu.assert_called_once()

                self.assertEqual(
                    env["MP_CRM_AUTH_WEB_ORIGIN"],
                    "https://crm.example.org",
                )
                self.assertIn("--external-proxy-network", options)
                self.assertEqual(
                    env["MP_CRM_EXTERNAL_NETWORK"], "shared-services"
                )
                self.assertEqual(env["MP_CRM_WEB_PROXY_ALIAS"], project + "-web")
                self.assertEqual(
                    upstream,
                    "http://" + env["MP_CRM_WEB_PROXY_ALIAS"] + ":3200",
                )

        answers["Reverse proxy location"] = "host"
        env, options = {"COMPOSE_PROJECT_NAME": "mp-crm"}, []

        with (
            patch.object(installer, "ask", answer),
            patch.object(
                installer, "automatic_port", return_value="3300"
            ),
            patch.object(installer, "choose_network") as menu,
        ):
            upstream = installer.network(env, options, "prod")
            menu.assert_not_called()

        self.assertEqual(options, [])
        self.assertEqual(upstream, "http://127.0.0.1:3300")


    def test_external_service_url_contract(self):
        self.assertTrue(installer.valid_redis_url("rediss://user:p%40ss@cache.local/1"))
        self.assertFalse(installer.valid_redis_url("redis://cache.local/abc"))
        self.assertFalse(installer.valid_redis_url("redis://cache.local:0"))
        self.assertFalse(installer.valid_s3_endpoint("https://user:pass@storage.local"))
        self.assertFalse(installer.valid_s3_endpoint("https://storage.local?secret"))
        self.assertTrue(
            installer.valid_s3_endpoint("https://storage.local:9443/objects")
        )

    def test_source_menu_uses_remote_tip_dates_and_checks_out_the_selected_tag(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            repo = base / "remote"
            repo.mkdir()
            env = {
                **os.environ,
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.org",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.org",
            }

            def git(*args, date="2020-01-01T00:00:00+00:00"):
                return subprocess.check_output(
                    ["git", *args],
                    cwd=repo,
                    text=True,
                    env={**env, "GIT_AUTHOR_DATE": date, "GIT_COMMITTER_DATE": date},
                ).strip()

            git("init", "--quiet", "-b", "main")
            (repo / "deploy").mkdir()
            (repo / "deploy/install-main.sh").touch()
            git("add", "deploy")
            git("commit", "--quiet", "-m", "first")
            tag_commit = git("rev-parse", "HEAD")
            git("tag", "-a", "v1.0.0", "-m", "release")
            git("switch", "--quiet", "-c", "v1.0.0")
            git(
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "next",
                date="2024-01-01T00:00:00+00:00",
            )
            git("branch", "refs/tags/example", "HEAD")
            for n in range(7):
                git("branch", f"old-{n}", tag_commit)

            # Use Git transport rather than direct filesystem ref enumeration.
            remote = repo.as_uri()
            refs = installer.recent_source_refs(remote, True)
            self.assertIn("refs/tags/v1.0.0", refs)
            self.assertLess(
                refs.index("refs/heads/v1.0.0"), refs.index("refs/heads/main")
            )
            self.assertNotIn(
                "refs/tags/v1.0.0", installer.recent_source_refs(str(repo), False)
            )
            with patch.dict(os.environ, MP_CRM_SOURCE_REPOSITORY=remote):
                with patch.object(
                    installer, "choose", return_value="refs/heads/main"
                ) as menu:
                    self.assertEqual(
                        installer.choose_version("source"), ("refs/heads/main", None)
                    )
                _, items, default = menu.call_args.args
                self.assertEqual(len(items), 7)  # Six refs plus manual entry.
                self.assertEqual(default, "refs/heads/main")
                self.assertEqual(items[0][0], default)
                self.assertIn("refs/heads/refs/tags/example", dict(items))
                self.assertEqual(items[-1][0], installer.MANUAL_REF)
                stage = base / "checkout"
                stage.mkdir()
                self.assertEqual(
                    installer.clone_source(stage, "refs/tags/v1.0.0"), tag_commit
                )
                self.assertIn(
                    "v1.0.0",
                    subprocess.check_output(
                        ["git", "-C", stage, "tag", "--points-at", "HEAD"], text=True
                    ).splitlines(),
                )

    def test_release_menu_limits_entries_and_requires_explicit_preview(self):
        from unittest.mock import patch

        listing = "\n".join(f"2.0.0-rc.{i} preview" for i in range(8, 0, -1))
        with (
            patch.dict(os.environ, MP_CRM_RELEASE_ASSETS=""),
            patch.object(installer, "say"),
        ):
            with (
                patch.object(
                    installer, "release", return_value=listing + "\n1.0.0 stable"
                ),
                patch.object(installer, "choose", return_value="latest") as menu,
            ):
                self.assertEqual(installer.choose_version("prod"), ("1.0.0", None))
                _, items, default = menu.call_args.args
                self.assertEqual(default, "latest")
                self.assertEqual(len(items), 7)
            with (
                patch.object(installer, "release", return_value=listing),
                patch.object(
                    installer, "choose", return_value=installer.MANUAL_REF
                ) as menu,
                patch.object(installer, "ask", return_value="v2.0.0-rc.1") as manual,
            ):
                self.assertEqual(installer.choose_version("prod"), ("2.0.0-rc.1", None))
                self.assertEqual(menu.call_args.args[2], installer.MANUAL_REF)
                valid = manual.call_args.kwargs["valid"]
                self.assertTrue(valid("v2.0.0-rc.1"))
                self.assertFalse(valid("latest"))
                self.assertFalse(valid("unknown"))

    def test_default_project_names_and_collisions(self):
        from unittest.mock import patch

        for mode, first, second in (
            ("prod", "mp-crm", "mp-crm-2"),
            ("source", "mp-crm", "mp-crm-2"),
        ):
            with (
                self.subTest(mode=mode),
                patch.object(
                    installer, "host_available", side_effect=[True, False, True]
                ),
            ):
                with installer.free_project(mode) as project:
                    self.assertEqual(project, first)
                with installer.free_project(mode) as project:
                    self.assertEqual(project, second)

    def test_deferred_development_projects_have_unique_names(self):
        from unittest.mock import patch

        with (
            patch.object(
                installer.secrets, "token_hex",
                side_effect=["a" * 16, "b" * 16, "c" * 16],
            ),
            patch.object(
                installer, "host_available",
                side_effect=[True, False, True],
            ),
        ):
            with installer.free_project("dev") as first:
                self.assertEqual(first, "mp-crm-dev-" + "a" * 16)
            with installer.free_project("dev") as second:
                self.assertEqual(second, "mp-crm-dev-" + "c" * 16)

    def test_existing_development_configuration_is_preserved(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env = root / ".env"
            env.write_text("EXISTING_CONFIGURATION=keep")
            source = root / "source.txt"
            source.write_text("uncommitted source changes")

            with (
                patch.object(installer, "prepare_development_tools") as tools,
                patch.object(installer, "development_prepared"),
                patch.object(installer, "start") as start,
                patch.object(installer, "configure_instance") as configure,
            ):
                installer.configure_existing_development(root)
                tools.assert_called_once_with(root)
                configure.assert_not_called()
                start.assert_not_called()

            self.assertEqual(env.read_text(), "EXISTING_CONFIGURATION=keep")
            self.assertEqual(source.read_text(), "uncommitted source changes")

    def test_explicit_branch_preserves_matching_existing_checkout(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", "-b", "develop", root], check=True)
            (root / "package.json").write_text('{"name":"mp-crm"}')
            (root / ".env").write_text("EXISTING_CONFIGURATION=keep")
            with (
                patch.object(installer, "ask", return_value=str(root)),
                patch.object(installer, "configure_existing_development") as prepare,
                patch.object(installer, "clone_source") as clone,
            ):
                with self.assertRaisesRegex(ValueError, "requested branch"):
                    installer.install("dev", branch="feature/another")
                prepare.assert_not_called()
                installer.install("dev", branch="develop")
                prepare.assert_called_once_with(root)
                clone.assert_not_called()
            self.assertEqual((root / ".env").read_text(), "EXISTING_CONFIGURATION=keep")
            self.assertEqual(
                subprocess.check_output(
                    ["git", "symbolic-ref", "HEAD"], cwd=root, text=True
                ).strip(),
                "refs/heads/develop",
            )

    def test_existing_tools_follow_project_pins(self):
        from unittest.mock import patch

        root = DEPLOY.parent
        pnpm, node, uv, python = installer.development_pins(root)

        with (
            patch.object(
                installer, "probe_version",
                side_effect=[pnpm, pnpm, "v" + node, "v" + node, "uv " + uv, "uv " + uv],
            ),
            patch.object(installer, "run") as run,
            patch.object(installer, "say"),
            patch.object(installer, "tool_consent") as consent,
        ):
            installer.prepare_development_tools(root)
            consent.assert_not_called()
            run.assert_called_once_with(
                ["uv", "python", "install", python],
                cwd=root / "app/server",
            )

    def test_competing_project_lock(self):
        with installer.project_lock("installer-contract"):
            with self.assertRaisesRegex(ValueError, "Another installation"):
                with installer.project_lock("installer-contract"):
                    self.fail("Concurrent installation was admitted")


    def test_external_service_question_order_and_private_admin(self):
        from unittest.mock import patch

        questions = []
        secrets_seen = []

        def ask(label, default="", choices=(), **kwargs):
            questions.append(label)
            if kwargs.get("secret"):
                secrets_seen.append(label)
            return {
                "PostgreSQL": "external", "Redis": "external",
                "PostgreSQL cluster administrator": "cluster-owner",
                "PostgreSQL cluster administrator password": "admin-secret-unique",
            }.get(label, default)

        def network(label):
            questions.append(label)
            return "shared"

        env, options = {}, ["--external-proxy-network"]
        with (
            patch.object(installer, "ask", ask),
            patch.object(installer, "choose_network", network),
            patch.object(installer, "say"),
        ):
            db, cache, admin = installer.dependencies(env, options)
        self.assertEqual((db, cache), ("external", "external"))
        self.assertEqual(questions[:5], [
            "PostgreSQL", "PostgreSQL location", "Redis", "Redis location",
            "Existing external Docker network",
        ])
        self.assertLess(questions.index("PostgreSQL hostname"), questions.index("Redis hostname"))
        self.assertEqual(questions.count("Existing external Docker network"), 1)
        self.assertEqual(admin.username, "cluster-owner")
        self.assertEqual(admin.password, "admin-secret-unique")
        self.assertIn("PostgreSQL cluster administrator password", secrets_seen)
        self.assertNotIn(admin.password, repr(admin))
        self.assertNotIn(admin.password, repr(env))

    def test_postgres_preflight_version_permissions_and_secret_transport(self):
        from unittest.mock import patch

        admin = installer.DatabaseAdministrator("cluster-owner", "test-admin-secret")
        for response, error in (
            ("180007|t|f|f\n", None),
            ("180007|f|t|t\n", None),
            ("170003|t|t|t\n", "PostgreSQL 18"),
            ("190000|t|t|t\n", "PostgreSQL 18"),
            ("180007|f|t|f\n", "CREATEROLE"),
            ("180007|f|f|t\n", "CREATEDB"),
        ):
            with self.subTest(response=response), patch.object(installer.subprocess, "run") as probe:
                probe.return_value = subprocess.CompletedProcess([], 0, response, "")
                if error:
                    with self.assertRaisesRegex(ValueError, error):
                        installer.check_database_administrator(["crm"], Path("/instance"), admin)
                else:
                    installer.check_database_administrator(["crm"], Path("/instance"), admin)
                args, kwargs = probe.call_args
                self.assertNotIn(admin.password, repr(args))
                self.assertEqual(kwargs["input"], admin.password + "\n")
                self.assertIn("--no-deps", args[0])
                self.assertIn("PGCONNECT_TIMEOUT=8", args[0])
                self.assertIn("SELECT current_setting", args[0][-1])
                self.assertNotIn("CREATE ", args[0][-1])

    def test_external_preflight_reuses_staged_configuration_and_redis_image(self):
        import json
        from contextlib import nullcontext
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file = root / "private.env"
            configuration = {
                "name": "mp-crm",
                "services": {
                    "app": {"environment": {"MP_CRM_CACHE_REDIS_URL": "rediss://:redis%3Asecret@cache.example.org:6380/0"}},
                    "db-tools": {"environment": {"PGHOST": "postgres", "PGPORT": "5432"}},
                    "redis": {"image": "redis:fixture-pin"},
                },
            }
            calls = []

            def probe(command, **kwargs):
                calls.append((command, kwargs))
                if "--override" in command:
                    path = Path(command[command.index("--override") + 1])
                    self.assertEqual(json.loads(path.read_text()), {
                        "services": {"db-tools": {"image": "redis:fixture-pin"}},
                    })
                    return subprocess.CompletedProcess(command, 0, "PONG\n", "")
                return subprocess.CompletedProcess(command, 0, "180007|f|t|t\n", "")

            options = ["--external-postgres", "--external-data-network"]
            with (
                patch.object(installer, "run", return_value=json.dumps(configuration)) as config,
                patch.object(installer.subprocess, "run", side_effect=probe),
                patch.object(installer, "preflight_network", return_value=nullcontext()),
                patch.object(installer, "say") as say,
            ):
                installer.check_external_services(
                    root, installer.DatabaseAdministrator("cluster-owner", "admin-secret"),
                    env_file=env_file, options=options,
                )
            self.assertEqual(len(calls), 2)
            commands = [config.call_args.args[0], *(command for command, _ in calls)]
            for command in commands:
                self.assertIn("--env-file", command)
                self.assertIn(env_file, command)
                for option in options:
                    self.assertIn(option, command)
                self.assertNotIn("admin-secret", repr(command))
                self.assertNotIn("redis:secret", repr(command))
            redis, kwargs = calls[1]
            self.assertIn("--tls", redis)
            self.assertIn("--sni", redis)
            self.assertIn("--cacert", redis)
            self.assertEqual(kwargs["input"], "redis:secret\n")
            self.assertNotIn("admin-secret", repr(say.call_args_list))
            self.assertNotIn("redis:secret", repr(say.call_args_list))

    def test_external_preflight_does_not_probe_bundled_or_disabled_services(self):
        import json
        from unittest.mock import patch

        for url, options in (("", []), ("redis://internal:6379/0", ["--cache"])):
            with self.subTest(url=url), tempfile.TemporaryDirectory() as directory:
                configuration = {"services": {"app": {"environment": {"MP_CRM_CACHE_REDIS_URL": url}}}}
                with (
                    patch.object(installer, "run", return_value=json.dumps(configuration)),
                    patch.object(installer.subprocess, "run") as probe,
                ):
                    installer.check_external_services(Path(directory), options=options)
                probe.assert_not_called()

    def test_external_failure_messages_never_repeat_service_output(self):
        from unittest.mock import patch

        for detail, expected in (
            ("could not translate host name secret-canary", "hostname does not resolve"),
            ("password authentication failed secret-canary", "Authentication failed"),
            ("no pg_hba.conf entry secret-canary", "access rules"),
            ("connection refused secret-canary", "unreachable"),
            ("SSL error secret-canary", "TLS verification"),
            ("unexpected error secret-canary", "Docker access"),
        ):
            with self.subTest(detail=detail):
                result = subprocess.CompletedProcess([], 1, "secret-canary", detail)
                message = installer.external_connection_error("PostgreSQL", result)
                self.assertIn(expected, message)
                self.assertNotIn("secret-canary", message)
                with patch.object(installer.subprocess, "run", return_value=result):
                    with self.assertRaises(ValueError) as raised:
                        installer.check_database_administrator(
                            ["crm"], Path("/instance"),
                            installer.DatabaseAdministrator("postgres", "secret-canary"),
                        )
                self.assertNotIn("secret-canary", str(raised.exception))

    def test_preflight_cleans_only_new_empty_owned_network(self):
        import json
        from unittest.mock import patch

        configuration = {"name": "mp-crm", "networks": {"default": {"name": "mp-crm_default"}}}
        for existed, owner, containers, removed in (
            (False, "mp-crm", {}, True),
            (True, "mp-crm", {}, False),
            (False, "other-project", {}, False),
            (False, "mp-crm", {"active": {}}, False),
        ):
            with self.subTest(existed=existed, owner=owner, containers=containers):
                calls = []

                def docker(command, **kwargs):
                    calls.append(command)
                    if len(calls) == 1:
                        return subprocess.CompletedProcess(command, 0 if existed else 1)
                    return subprocess.CompletedProcess(command, 0, json.dumps([{
                        "Labels": {"com.docker.compose.project": owner, "com.docker.compose.network": "default"},
                        "Containers": containers,
                    }]), "")

                with patch.object(installer.subprocess, "run", side_effect=docker):
                    with self.assertRaisesRegex(RuntimeError, "probe failed"):
                        with installer.preflight_network(configuration):
                            raise RuntimeError("probe failed")
                self.assertEqual(any(command[2] == "rm" for command in calls), removed)
                self.assertTrue(all(command[-1] == "mp-crm_default" for command in calls))

    def test_database_provisioning_reuses_ephemeral_administrator(self):
        from unittest.mock import patch

        owner_secret, admin_secret = "owner-secret", "admin-secret"
        state = {"phase": "provision"}
        configuration = {"services": {"install": {"environment": {
            "MP_CRM_DATABASE_USER": "new_owner", "MP_CRM_DATABASE_NAME": "new_database",
            "MP_CRM_DATABASE_PASSWORD": owner_secret,
        }}}}
        calls = []

        def probe(command, **kwargs):
            calls.append((command, kwargs))
            if len(calls) in (1, 2):
                return subprocess.CompletedProcess(command, 1, "", "")
            if len(calls) == 3:
                return subprocess.CompletedProcess(command, 0, "", "")
            return subprocess.CompletedProcess(command, 0, "t\n", "")

        with (
            patch.object(installer, "installed_configuration", return_value=configuration),
            patch.object(installer.subprocess, "run", side_effect=probe),
            patch.object(installer, "database_administrator") as prompt,
            patch.object(installer, "store_state") as save,
            patch.object(installer, "say") as say,
        ):
            installer.provision_database(
                Path("/instance"), state, installer.DatabaseAdministrator("cluster-owner", admin_secret),
            )
        prompt.assert_not_called()
        self.assertEqual(state["phase"], "initialize")
        self.assertNotIn(admin_secret, repr(save.call_args_list))
        self.assertNotIn(owner_secret, repr(save.call_args_list))
        self.assertNotIn(admin_secret, repr(say.call_args_list))
        for command, _ in calls:
            self.assertNotIn(admin_secret, repr(command))
            self.assertNotIn(owner_secret, repr(command))
        data = calls[2][1]["input"]
        self.assertTrue(data.startswith(admin_secret + "\nSCRAM-SHA-256$"))
        self.assertNotIn(owner_secret, data)


if __name__ == "__main__":
    unittest.main()
