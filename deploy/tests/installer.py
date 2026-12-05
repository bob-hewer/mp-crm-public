"""Public pipe/terminal contract and private configuration encoding."""

import importlib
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
installer = importlib.import_module("install")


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
            self.assertEqual(set(root.iterdir()), {repository, curl})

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


    def test_interrupted_password_delivery(self):
        import io
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = {"mode": "source", "phase": "verify"}
            installer.store_state(root, state)
            pending = installer.pending_password(root)
            pending.write_text("example-generated-password")
            terminal = io.StringIO()
            with (
                patch.object(installer, "run"),
                patch.object(installer, "TTY", terminal),
                patch.object(
                    installer,
                    "installed_settings",
                    return_value=("project", "https://localhost", "cookie"),
                ),
                patch.object(installer, "caddy_trust"),
                patch.object(
                    installer, "ready", side_effect=[ValueError("offline"), None, None]
                ),
            ):
                with self.assertRaisesRegex(ValueError, "offline"):
                    installer.start(root, state)
                self.assertNotIn(pending.read_text(), terminal.getvalue())
                installer.start(root, state)
                installer.start(root, state)
            self.assertFalse(pending.exists())
            self.assertEqual(terminal.getvalue().count("example-generated-password"), 1)
            self.assertIn("IT WILL NOT BE SHOWN AGAIN", terminal.getvalue())

    def test_domain_and_administrator_email(self):
        for domain in ("LocalHost", "crm.example.org"):
            self.assertTrue(installer.valid_domain(domain))
        for domain in (
            "127.0.0.1",
            "127.0.0.2",
            "site.localhost",
            "https://example.org",
        ):
            self.assertFalse(installer.valid_domain(domain))
        self.assertTrue(installer.valid_email("User.Name+crm@example.org"))
        for mailbox in ("two..dots@example.org", "user@-host.org", "юзер@example.org"):
            self.assertFalse(installer.valid_email(mailbox))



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

        for mode in ("prod", "source", "dev"):
            with self.subTest(mode=mode):
                env, options = {}, []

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
                self.assertEqual(
                    upstream,
                    "http://" + env["MP_CRM_WEB_PROXY_ALIAS"] + ":3200",
                )

        answers["Reverse proxy location"] = "host"
        env, options = {}, []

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


if __name__ == "__main__":
    unittest.main()
