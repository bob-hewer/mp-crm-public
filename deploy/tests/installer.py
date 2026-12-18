"""Public pipe/terminal contract and private configuration encoding."""

import importlib
import io
import json
import os
import pty
import runpy
import select
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))
installer = importlib.import_module("install")
releases = importlib.import_module("release")


def legacy_compose(image):
    return """name: ${COMPOSE_PROJECT_NAME}
x-crm-image: &crm-image """ + image + """
services:
  db:
    image: postgres:19.0-alpine
    volumes:
      - postgres-data:/var/lib/postgresql
  redis:
    image: redis:8.12.2-alpine
    volumes:
      - redis-data:/data
  server:
    image: *crm-image
    environment:
      HTTP_TRUSTED_ORIGIN: ${HTTP_TRUSTED_ORIGIN}
    volumes:
      - state:/var/lib/mpcrm
      - control:/run/mpcrm
  install:
    image: *crm-image
    volumes:
      - control:/run/mpcrm:ro
  proxy:
    image: *crm-image
    ports: ['127.0.0.1:${HTTP_PORT:-3200}:8080']
    networks: [default, external-web]

volumes:
  postgres-data:
  redis-data:
  state:
  control:

networks:
  external-web:
    external: true
"""


class InstallTests(unittest.TestCase):
    def test_host_preflight(self):
        subprocess.run(["bash", DEPLOY / "tests/install-host.sh"], check=True)

    def checkout_files(self, repo):
        for path in (
            "deploy/go-dev/initialize.sh",
            "deploy/go-production/compose.yaml",
            "scripts/dev/test-up.sh",
            "docker-compose.yaml",
        ):
            (repo / path).parent.mkdir(parents=True, exist_ok=True)
            (repo / path).touch()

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
                "DB_PASSWORD": "fixture \" ' # \\ $DB_PASSWORD $(touch unexpected)",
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

    def test_piped_entry_uses_terminal_and_pins_modules(self):
        self.run_piped_source_wizard(empty_release_catalogue=False)

    def test_branch_arguments_fail_before_host_preparation(self):
        for entry in ("install-prod.sh", "install-dev.sh"):
            for arguments in (
                ["--branch"],
                ["--branch", ""],
                ["--branch", "--source"],
                ["--branch", "first", "--branch", "second"],
                ["--unknown"],
            ):
                with self.subTest(entry=entry, arguments=arguments):
                    result = subprocess.run(
                        ["bash", str(DEPLOY / entry), *arguments],
                        check=False,
                        capture_output=True,
                        text=True,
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
            subprocess.run(["git", "branch", "feature/example"], cwd=repository, check=True)
            # feature/example stays at the incompatible commit. The installer
            # marker makes the next commit on main a compatible source tree.
            self.checkout_files(repository)
            subprocess.run(["git", "add", "."], cwd=repository, check=True)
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
                subprocess.run(["git", "branch", explicit_branch], cwd=repository, check=True)
            # Only replace network transfer and preflight. Run the actual public
            # entry, pinned loader, dialogue and cancellation path.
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
  *"/$REVISION/deploy/"*) cat "$REAL_DEPLOY/${url#*/$REVISION/deploy/}" > "$dest" ;;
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
                            if explicit_branch
                            else ""
                        ),
                    ],
                    env,
                )
            prompts = iter(
                [
                    ("English", ""),
                    ("Installation directory", str(target)),
                    *(
                        []
                        if explicit_branch
                        else [
                            (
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
                            ("Source branch or tag", ""),
                        ]
                    ),
                    ("Local HTTP port", ""),
                    ("Browser access", ""),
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
                    if prompt and prompt[0].encode() in pending and pending.rstrip().endswith(b":"):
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
                    transcript.index(b"Local HTTP port"),
                )
            if explicit_branch:
                self.assertNotIn(b"Installation source", transcript)
                self.assertNotIn(b"does not support this installer", transcript)
            else:
                self.assertLess(
                    transcript.index(b"does not support this installer"),
                    transcript.index(b"Local HTTP port"),
                )
            self.assertIn(
                ("Branch: " + (explicit_branch or "main") + "\r\nBrowser address:").encode(),
                transcript,
            )
            self.assertIn(b"> 1) yes", transcript.split(b"Install and start?")[-1])
            self.assertIn(b"http://localhost:3200", transcript)
            self.assertNotIn(b"Administrator", transcript)
            self.assertNotIn(b"password", transcript)
            self.assertFalse(target.exists())
            locks = root / f"mp-crm-install-{os.getuid()}"
            self.assertEqual(set(root.iterdir()), {repository, curl, locks})
            self.assertEqual(locks.stat().st_mode & 0o777, 0o700)
            self.assertEqual((locks / "mp-crm").read_text(), "")

    def test_source_menu_uses_remote_tip_dates_and_checks_out_the_selected_tag(self):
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
            self.checkout_files(repo)
            git("add", ".")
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
            self.assertLess(refs.index("refs/heads/v1.0.0"), refs.index("refs/heads/main"))
            self.assertNotIn("refs/tags/v1.0.0", installer.recent_source_refs(str(repo), False))
            with patch.dict(os.environ, MP_CRM_SOURCE_REPOSITORY=remote):
                with patch.object(installer, "choose", return_value="refs/heads/main") as menu:
                    self.assertEqual(installer.choose_version("source"), ("refs/heads/main", None))
                _, items, default = menu.call_args.args
                self.assertEqual(len(items), 7)  # Six refs plus manual entry.
                self.assertEqual(default, "refs/heads/main")
                self.assertEqual(items[0][0], default)
                self.assertIn("refs/heads/refs/tags/example", dict(items))
                self.assertEqual(items[-1][0], installer.MANUAL_REF)
                stage = base / "checkout"
                stage.mkdir()
                self.assertEqual(installer.clone_source(stage, "refs/tags/v1.0.0"), tag_commit)
                self.assertIn(
                    "v1.0.0",
                    subprocess.check_output(
                        ["git", "-C", stage, "tag", "--points-at", "HEAD"], text=True
                    ).splitlines(),
                )

    def test_release_menu_limits_entries_and_requires_explicit_preview(self):
        listing = "\n".join(f"2.0.0-rc.{i} preview" for i in range(8, 0, -1))
        with (
            patch.dict(os.environ, MP_CRM_RELEASE_ASSETS=""),
            patch.object(installer, "say"),
        ):
            with (
                patch.object(installer, "release", return_value=listing + "\n1.0.0 stable"),
                patch.object(installer, "choose", return_value="latest") as menu,
            ):
                self.assertEqual(installer.choose_version("prod"), ("1.0.0", None))
                _, items, default = menu.call_args.args
                self.assertEqual(default, "latest")
                self.assertEqual(len(items), 7)
            with (
                patch.object(installer, "release", return_value=listing),
                patch.object(installer, "choose", return_value=installer.MANUAL_REF) as menu,
                patch.object(installer, "ask", return_value="v2.0.0-rc.1") as manual,
            ):
                self.assertEqual(installer.choose_version("prod"), ("2.0.0-rc.1", None))
                self.assertEqual(menu.call_args.args[2], installer.MANUAL_REF)
                valid = manual.call_args.kwargs["valid"]
                self.assertTrue(valid("v2.0.0-rc.1"))
                self.assertFalse(valid("latest"))
                self.assertFalse(valid("unknown"))

    def test_default_project_names_and_collisions(self):
        for mode, first, second in (
            ("prod", "mp-crm", "mp-crm-2"),
            ("source", "mp-crm", "mp-crm-2"),
        ):
            with (
                self.subTest(mode=mode),
                patch.object(installer, "host_available", side_effect=[True, False, True]),
            ):
                with installer.free_project(mode) as project:
                    self.assertEqual(project, first)
                with installer.free_project(mode) as project:
                    self.assertEqual(project, second)

    def test_deferred_development_projects_have_unique_names(self):
        with (
            patch.object(
                installer.secrets,
                "token_hex",
                side_effect=["a" * 16, "b" * 16, "c" * 16],
            ),
            patch.object(
                installer,
                "host_available",
                side_effect=[True, False, True],
            ),
        ):
            with installer.free_project("dev") as first:
                self.assertEqual(first, "mp-crm-dev-" + "a" * 16)
            with installer.free_project("dev") as second:
                self.assertEqual(second, "mp-crm-dev-" + "c" * 16)

    def test_existing_development_configuration_is_preserved(self):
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
        root = DEPLOY.parent
        pnpm, node = installer.development_pins(root)

        with (
            patch.object(
                installer,
                "probe_version",
                side_effect=[pnpm, pnpm, "v" + node, "v" + node],
            ),
            patch.object(installer, "run") as run,
            patch.object(installer, "say"),
            patch.object(installer, "tool_consent") as consent,
        ):
            installer.prepare_development_tools(root)
            consent.assert_not_called()
            run.assert_not_called()

    def test_competing_project_lock(self):
        with (
            installer.project_lock("installer-contract"),
            self.assertRaisesRegex(ValueError, "Another installation"),
            installer.project_lock("installer-contract"),
        ):
            self.fail("Concurrent installation was admitted")

    def test_free_port_and_local_origin_agree(self):
        with (
            patch.object(installer, "host_available", side_effect=[False, True, True]),
            patch.object(installer, "ask", side_effect=lambda label, default, *a, **kw: default),
        ):
            settings = installer.project_settings("mp-crm-2", "prod")
        self.assertEqual(settings["HTTP_TRUSTED_ORIGIN"], "http://localhost:3300")
        self.assertEqual(settings["HTTP_PORT"], "3300")
        self.assertEqual(settings["MP_CRM_HOST"], "localhost")
        self.assertEqual(settings["DB_NAME"], "mp_crm_2")

    def test_local_and_public_ports_are_independent(self):
        with (
            patch.object(installer, "host_available", return_value=True),
            patch.object(
                installer, "ask", side_effect=["3200", "external", "CRM.Example.test:8443/"]
            ),
        ):
            settings = installer.project_settings("mp-crm", "prod")
        self.assertEqual(settings["HTTP_TRUSTED_ORIGIN"], "https://crm.example.test:8443")
        self.assertEqual(settings["MP_CRM_HOST"], "crm.example.test")
        self.assertNotIn("HTTP_PORT", settings)
        self.assertEqual(
            set(settings) | {"MP_CRM_IMAGE_REPOSITORY", "MP_CRM_IMAGE_TAG"},
            {
                line.split("=")[0]
                for line in (DEPLOY / "go-production/.env.example").read_text().splitlines()
                if line and not line.startswith("#")
            },
        )
        self.assertNotEqual(settings["DB_PASSWORD"], settings["REDIS_PASSWORD"])
        for url in [
            "https://user@host",
            "http://host",
            "host:0",
            "host:99999",
            "host/path",
            "host?q",
            "host#f",
        ]:
            self.assertIsNone(installer.normalized_web_origin(url, "https"))

    def test_checked_out_source_uses_production_image_and_keeps_secrets_private(self):
        for legacy in (False, True):
            with self.subTest(legacy=legacy):
                self.configure_source(legacy)

    def configure_source(self, legacy):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "instance"
            stage = Path(directory) / "stage"
            stage.mkdir()
            source = stage / "deploy/go-production"
            source.mkdir(parents=True)
            compose = (DEPLOY / "go-production/compose.yaml").read_text()
            if legacy:
                compose = compose.replace(
                    installer.IMAGE_VARIABLES, "${MP_CRM_IMAGE:?Provide a production image}"
                )
            (source / "compose.yaml").write_text(compose)
            shutil.copyfile(DEPLOY.parent / "docker-compose.yaml", stage / "docker-compose.yaml")
            shutil.copyfile(DEPLOY.parent / "package.json", stage / "package.json")
            revision = "f" * 40
            image = "mp-crm-2-production:" + revision
            with (
                patch.dict(
                    os.environ,
                    {"HTTP_PORT": "65000", "COMPOSE_FILE": "bad", "REDIS_PASSWORD": "host-only"},
                ),
                patch.object(installer, "host_available", return_value=True),
                patch.object(installer, "ask", side_effect=["3200", "local", "yes"]),
                patch.object(installer, "say") as say,
                patch.object(installer, "start") as start,
                patch.object(installer, "build_production") as build,
            ):
                for name in installer.conflicting_environment():
                    os.environ.pop(name)
                installer.configure_project(
                    root, stage, "source", "main", revision, None, "mp-crm-2"
                )
                build.assert_called_once_with(stage, image, revision)
                marker = installer.state_file(root).read_text()
                state = json.loads(marker)
                start.assert_called_once_with(root, state, ("http://localhost:3200", 3200))
                self.assertEqual(state["image"], image)
                self.assertEqual(
                    installer.production_configuration(root, state), ("http://localhost:3200", 3200)
                )
                with self.assertRaisesRegex(ValueError, "does not match"):
                    installer.production_configuration(root, {**state, "project": "another"})
            env = root / ".env"
            self.assertEqual(env.stat().st_mode & 0o777, 0o600)
            self.assertFalse((root / ".runtime/initial-password").exists())
            self.assertFalse((root / ".crm-options").exists())
            self.assertEqual((root / "compose.yaml").read_text(), compose)
            if legacy:
                self.assertIn(f'MP_CRM_IMAGE="{image}"', env.read_text())
                self.assertNotIn("MP_CRM_IMAGE_TAG=", env.read_text())
            else:
                self.assertIn('MP_CRM_IMAGE_REPOSITORY="mp-crm-2-production"', env.read_text())
                self.assertIn(f'MP_CRM_IMAGE_TAG="{revision}"', env.read_text())
                self.assertNotIn("MP_CRM_IMAGE=", env.read_text())
            with self.assertRaises(FileExistsError):
                installer.write_env(root, {})
            for line in env.read_text().splitlines():
                name, value = line.split("=", 1)
                if name.endswith("_PASSWORD"):
                    self.assertNotIn(value.strip('"'), marker + str(say.call_args_list))

    def local_release(self, assets, repository, version, digest):
        image = f"{repository}@{digest}"
        commit = "f" * 40
        name = releases.archive_name(version)
        template = "".join(f"{key}=\n" for key in sorted(releases.REQUIRED_SETTINGS))
        files = set(releases.REQUIRED)
        pinned = version == "0.1.0-alpha.3"
        compose = legacy_compose(image if pinned else installer.IMAGE_VARIABLES)
        if not pinned:
            files.add("deploy/crm.sh")
            template += f"MP_CRM_IMAGE_REPOSITORY={repository}\nMP_CRM_IMAGE_TAG={version}\n"
        manifest = {"version": version, "commit": commit, "image": image}
        overrides = {
            ".env.example": template,
            "compose.yaml": compose,
            "deploy/release.json": json.dumps(manifest),
        }
        with tarfile.open(assets / name, "w:gz") as archive:
            for path in sorted(files - overrides.keys()):
                archive.add(DEPLOY.parent / path, arcname=path)
            for path, content in overrides.items():
                entry = tarfile.TarInfo(path)
                entry.size = len(content.encode())
                archive.addfile(entry, io.BytesIO(content.encode()))
        checksum = releases.checksum((assets / name).read_bytes())
        (assets / f"{name}.sha256").write_text(f"{checksum[7:]}  {name}\n")
        evidence = {
            "version": version,
            "commit": commit,
            "candidate": image,
            "digest": digest,
            "deployment": {"name": name, "checksum": checksum},
        }
        (assets / "release-artifact.json").write_text(json.dumps(evidence))
        return image

    def test_pinned_release_uses_current_directories_only_for_new_installations(self):
        repository = "localhost:5042/mp-crm"
        version = "0.1.0-alpha.3"
        image = f"{repository}:{version}"
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            root = Path(directory)
            for key in installer.conflicting_environment():
                os.environ.pop(key)
            reference = self.local_release(root, repository, version, "sha256:" + "c" * 64)
            original = root / "existing"
            installer.release("unpack", version, root, original)
            installer.write_env(original, {
                "COMPOSE_PROJECT_NAME": "mp-crm",
                "HTTP_TRUSTED_ORIGIN": "http://localhost:3200",
            })
            state = {"mode": "prod", "project": "mp-crm", "image": reference, "phase": "ready"}
            with patch.object(installer, "acquire_image") as acquire:
                installer.prepare_start(original, state)
                acquire.assert_called_once_with(reference, reference)
            self.assertEqual((original / "compose.yaml").read_text(), legacy_compose(reference))
            fresh = root / "fresh"
            with (
                patch.object(installer, "host_available", return_value=True),
                patch.object(installer, "ask", side_effect=["3200", "local", "yes"]),
                patch.object(installer, "say"),
                patch.object(installer, "start"),
                patch.object(installer, "acquire_image") as acquire,
            ):
                installer.configure_project(fresh, root / "stage", "prod", version, None, root, "mp-crm-2")
                acquire.assert_called_once_with(reference, image)
            self.assertIn("./data/storage:", (fresh / "compose.yaml").read_text())
            self.assertIn(f"MP_CRM_IMAGE_TAG={version}", (fresh / ".env.example").read_text())
            self.assertTrue(os.access(fresh / "deploy/crm.sh", os.X_OK))

    def test_release_and_manual_update_verify_the_selected_tag(self):
        repository = "localhost:5042/mp-crm"
        version = "0.1.0-alpha.4"
        image = f"{repository}:{version}"
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            assets = Path(directory)
            previous = self.local_release(assets, repository, "0.1.0-alpha.3", "sha256:" + "b" * 64)
            legacy = assets / "legacy"
            self.assertEqual(installer.release("unpack", "0.1.0-alpha.3", assets, legacy), previous)
            self.assertIn(previous, (legacy / "compose.yaml").read_text())
            self.assertFalse((legacy / "deploy/crm.sh").exists())
            reference = self.local_release(assets, repository, version, "sha256:" + "a" * 64)
            root = Path(directory) / "instance"
            stage = Path(directory) / "stage"
            stage.mkdir()
            for name in installer.conflicting_environment():
                os.environ.pop(name)
            os.environ["MP_CRM_RELEASE_ASSETS"] = directory
            with (
                patch.object(installer, "host_available", return_value=True),
                patch.object(installer, "ask", side_effect=["3300", "local", "yes"]),
                patch.object(installer, "say"),
                patch.object(installer, "start") as start,
                patch.object(installer, "release", wraps=installer.release) as release,
                patch.object(installer, "acquire_image") as acquire,
            ):
                installer.configure_project(
                    root, stage, "prod", version, None, directory, "mp-crm"
                )
                release.assert_called_once_with("unpack", version, directory, stage)
                state = json.loads(installer.state_file(root).read_text())
                self.assertEqual((state["image"], state["reference"]), (image, reference))
                self.assertTrue(os.access(root / "deploy/crm.sh", os.X_OK))
                compose = (root / "compose.yaml").read_text()
                self.assertEqual(compose, (DEPLOY / "go-production/compose.yaml").read_text())
                self.assertIn("./data/postgres:", compose)
                self.assertIn("./data/redis:", compose)
                self.assertIn("./data/state:", compose)
                self.assertIn("./data/storage:", compose)
                self.assertIn("./data/control:", compose)
                self.assertEqual(compose.count("    image: " + installer.IMAGE_VARIABLES), 4)
                acquire.assert_called_once_with(reference, image)
                configuration = ("http://localhost:3300", 3300)
                start.assert_called_once_with(root, state, configuration)
                env = (root / ".env").read_text()
                self.assertIn(f'MP_CRM_IMAGE_REPOSITORY="{repository}"', env)
                self.assertIn(f'MP_CRM_IMAGE_TAG="{version}"', env)
                self.assertNotIn("MP_CRM_IMAGE=", env)

                # The same Compose and .env also result from a manual alpha.3
                # update. Its original installer saved only the pinned image.
                old = {**state, "image": previous}
                del old["reference"]
                release.reset_mock()
                acquire.reset_mock()
                with self.assertRaisesRegex(ValueError, "does not match"):
                    installer.prepare_start(root, old)
                old["phase"] = "ready"
                self.assertEqual(installer.prepare_start(root, old), configuration)
                self.assertEqual(old, {**state, "phase": "ready"})
                self.assertEqual(release.call_args.args[:3], ("unpack", version, directory))
                acquire.assert_called_once_with(reference, image)
                self.assertEqual(installer.prepare_start(root, old), configuration)
                self.assertEqual(release.call_count, 1)
                self.assertEqual((root / ".env").read_text(), env)
                (root / ".env").write_text(env.replace(repository, "localhost:5043/mp-crm"))
                with self.assertRaisesRegex(ValueError, "does not match"):
                    installer.prepare_start(root, old)
                # Returning to the previous release uses its own verified digest.
                self.local_release(assets, repository, "0.1.0-alpha.3", "sha256:" + "b" * 64)
                (root / ".env").write_text(env.replace(version, "0.1.0-alpha.3"))
                acquire.reset_mock()
                self.assertEqual(installer.prepare_start(root, old), configuration)
                acquire.assert_called_once_with(previous, f"{repository}:0.1.0-alpha.3")

    def test_release_digest_and_local_tag_must_match(self):
        repository = "ghcr.io/bob-hewer/mp-crm-public"
        image = f"{repository}:0.1.0-alpha.4"
        reference = f"{repository}@sha256:" + "a" * 64
        missing = subprocess.CompletedProcess([], 1)
        present = subprocess.CompletedProcess([], 0, json.dumps([reference]))
        wrong = subprocess.CompletedProcess([], 0, json.dumps([reference[:-1] + "b"]))
        pull = call(["docker", "pull", reference])
        tag = call(["docker", "image", "tag", reference, image])
        for responses, expected in (
            ([present], []),
            ([missing, present, present], [tag]),
            ([missing, missing, present], [pull, tag]),
        ):
            with (
                self.subTest(expected=expected),
                patch.object(installer.subprocess, "run", side_effect=responses) as inspect,
                patch.object(installer, "run") as docker,
            ):
                installer.acquire_image(reference, image)
                self.assertEqual(docker.call_args_list, expected)
                self.assertEqual(inspect.call_args.args[0][-1], image)
        with (
            patch.object(installer.subprocess, "run", return_value=wrong),
            patch.object(installer, "run") as docker,
            self.assertRaisesRegex(ValueError, "does not match"),
        ):
            installer.acquire_image(reference, image)
        docker.assert_not_called()

    def test_dev_prepares_only_the_local_env(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            stage = root / "staging"
            stage.mkdir()
            with (
                patch.object(installer, "host_available", return_value=True),
                patch.object(installer, "ask", side_effect=["3500", "local", "yes"]),
                patch.object(installer, "say"),
                patch.object(installer, "run") as run,
            ):
                installer.configure_project(
                    root, stage, "dev", "main", "a" * 40, None, "mp-crm-dev", existing=True
                )
                run.assert_not_called()
            self.assertFalse((root / "compose.yaml").exists())
            env = (root / ".env").read_text()
            self.assertIn('POSTGRES_PORT="0"', env)
            self.assertIn('REDIS_PUBLISH_PORT="0"', env)
            self.assertIn('HTTP_TRUSTED_ORIGIN="http://localhost:3500"', env)
            self.assertNotIn("ADMIN", env)

    def test_resume_uses_only_saved_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = {
                "mode": "prod",
                "phase": "start",
                "project": "mp-crm-test",
                "root": str(root),
                "image": "release",
            }
            installer.store_state(root, state)
            with (
                patch.dict(os.environ),
                patch.object(installer, "ask", side_effect=[str(root), "yes"]),
                patch.object(installer, "say"),
                patch.object(installer, "start") as start,
                patch.object(installer, "configure_new") as new,
            ):
                installer.install("prod")
            start.assert_called_once_with(root, state)
            new.assert_not_called()


class VolumeTransferTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tool = runpy.run_path(str(DEPLOY / "migrate-data.py"))
        cls.template = cls.tool["TEMPLATE"].read_text()

    original = legacy_compose(installer.IMAGE_VARIABLES)

    def test_move_preserves_proxy_network_and_installer_read_only_access(self):
        text = self.tool["convert"](self.original, self.template)
        inline = self.original.replace("x-crm-image: &crm-image " + installer.IMAGE_VARIABLES + "\n", "")
        self.assertEqual(text, self.tool["convert"](inline.replace("*crm-image", installer.IMAGE_VARIABLES), self.template))
        self.assertNotIn("\nvolumes:", text)
        self.assertIn("networks: [default, external-web]", text)
        self.assertTrue(text.endswith(self.original[self.original.index("\nnetworks:"):]))
        self.assertEqual(text.count("image: " + installer.IMAGE_VARIABLES), 4)
        self.assertEqual(text.count("condition: service_completed_successfully"), 2)
        self.assertIn("./data/control:/run/mpcrm:ro", text)
        self.assertIn("./data/storage:/var/lib/mpcrm/mpcrm/storage-data", text)

    def test_move_rejects_custom_volumes_and_missing_mounts(self):
        for before, after in (("  state:\n", "  state:\n    external: true\n"),
                              ("- control:", "- another:"), ("state:/var/lib/mpcrm", "state:/other")):
            with self.subTest(before=before), self.assertRaises(self.tool["Error"]):
                self.tool["convert"](self.original.replace(before, after), self.template)

    def test_failed_copy_restores_original_configuration_and_retains_snapshot(self):
        cls = self.tool["Installation"]
        volumes = {name: {"name": "sample_" + name} for name in self.tool["VOLUMES"]}
        config = {"name": "sample", "services": {}, "volumes": volumes}
        with tempfile.TemporaryDirectory() as directory, patch.object(cls, "config", return_value=config):
            root = Path(directory)
            (root / "deploy").mkdir()
            (root / "compose.yaml").write_text(self.original)
            (root / ".env").write_text("COMPOSE_PROJECT_NAME=sample\n")
            (root / "deploy/go-backup.py").touch()
            instance = cls(root)
            labels = {"com.docker.compose.project": "sample"}
            inspect = json.dumps([{"CreatedAt": "sample", "Labels": labels}])
            error = self.tool["Error"]
            def docker(*args):
                if args[:2] == ("volume", "inspect"):
                    return inspect
                if args[0] == "ps":
                    return ""
                self.fail(f"Unexpected Docker call {args}")

            with (
                patch.object(instance, "preflight", return_value=({}, "image", "revision")),
                patch.object(instance, "compose", return_value="") as compose,
                patch.object(instance, "start") as start,
                patch.dict(cls.move.__globals__, docker=docker,
                           volume_command=Mock(side_effect=error("copy failed"))),
            ):
                instance.move(check=True)
                self.assertFalse(instance.history.exists())
                instance.data.mkdir()
                with self.assertRaisesRegex(error, "Existing data"):
                    instance.move()
                compose.assert_not_called()
                instance.data.rmdir()
                with self.assertRaisesRegex(error, "copy failed"):
                    instance.move()
                start.assert_called_once()
            self.assertEqual(instance.file.read_text(), self.original)
            self.assertFalse(instance.data.exists())
            archived, = instance.history.parent.glob("rollback-*")
            self.assertTrue((archived / "copy").is_dir())
            self.assertEqual((archived / "compose.yaml").read_text(), self.original)
            archived.rename(instance.history)
            with (
                patch.object(instance, "compose", return_value="") as compose,
                patch.dict(cls.move.__globals__, docker=Mock(side_effect=[inspect, "different-container"])),
                self.assertRaisesRegex(error, "Another project"),
            ):
                instance.rollback()
            compose.assert_called_once_with("ps", "-aq", "--no-trunc")


if __name__ == "__main__":
    unittest.main()
