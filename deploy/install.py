"""Interactive setup for the Go daemon and the React client."""

import fcntl
import ipaddress
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from urllib.parse import urlsplit

from install_i18n import tr
from release import IMAGE_VARIABLES, PINNED_COMPOSE_VERSION, VOLUME_RELEASES, image_settings, version_key

TOOLS = Path(__file__).resolve().parent
REPO = "https://github.com/bob-hewer/mp-crm-public.git"
PROJECT = re.compile(r"[a-z0-9][a-z0-9_-]{0,47}")
TTY = None
ANSWERS = None


def say(message):
    print(tr(message), file=TTY, flush=True)


def choose(label, items, default=None):
    arguments = ["bash", TOOLS / "install-menu.sh", label, default or ""]
    for value, display in items:
        arguments.extend((value, display))
    return subprocess.check_output(arguments, text=True).removesuffix("\n")


def ask(label, default="", choices=(), valid=None):
    if choices:
        return choose(tr(label), [(c, tr(c)) for c in choices], default)
    while True:
        prompt = tr(label)
        if default:
            prompt += f" [{default}]"
        TTY.write(prompt + ": ")
        TTY.flush()
        line = ANSWERS.readline()
        if not line:
            raise EOFError
        value = line.rstrip("\r\n") or default
        if any(ord(c) < 32 or ord(c) == 127 for c in value):
            say("Control characters are unsupported.")
        elif valid and not valid(value):
            say("Invalid value. Please try again.")
        else:
            return value


def run(args, *, cwd=None, capture=False, umask=-1):
    result = subprocess.run(
        args,
        cwd=cwd,
        text=True,
        check=True,
        stdout=subprocess.PIPE if capture else None,
        umask=umask,
    )
    if capture:
        return result.stdout.strip()


def host_available(name, *args):
    result = subprocess.run(
        [
            "bash",
            "-c",
            'source "$1"; shift; "$@"',
            "host",
            str(TOOLS / "install-host.sh"),
            name,
            *args,
        ],
        pass_fds=(3,),
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    if result.returncode == 2:
        return False
    if result.returncode:
        raise ValueError(result.stderr.strip() or tr("Docker preflight failed."))
    return True


def release(command, *args):
    return run([sys.executable, TOOLS / "release.py", command, *args], capture=True)


def release_image(version, stage, assets):
    if assets:
        return release("unpack", version, assets, stage)
    return release("fetch", version, stage)


def use_data_directories(stage, repository, version):
    # Only a fresh installation can change the historic volume layout without
    # moving data. The selected image and its digest still come from the release.
    if version not in VOLUME_RELEASES or (stage / "deploy/go-production/compose.yaml").exists():
        return
    (stage / "compose.yaml").write_bytes((TOOLS / "go-production/compose.yaml").read_bytes())
    for file in ("go-backup.py", "crm.sh", "release.py", "INSTALL.md"):
        target = stage / "deploy" / file
        target.write_bytes((TOOLS / file).read_bytes())
        target.chmod(0o700 if file.endswith(".sh") else 0o600)
    if version == PINNED_COMPOSE_VERSION:
        with (stage / ".env.example").open("a") as out:
            for key, value in image_settings(repository, version).items():
                out.write(f"{key}={value}\n")


def env_line(key, value):
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("$", "$$")
    return f'{key}="{escaped}"\n'


def token():
    return secrets.token_hex(24)


def valid_host(value):
    try:
        ipaddress.ip_address(value)
        return "%" not in value
    except ValueError:
        return len(value) <= 253 and all(
            re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", label)
            for label in value.split(".")
        )


def port(label, default):
    return ask(
        label,
        default,
        valid=lambda x: x.isascii() and x.isdigit() and len(x) <= 5 and 0 < int(x) < 65536,
    )


def published_port(label, bind, default):
    candidate = default
    while candidate <= 65535:
        if host_available("host_check_port", bind, str(candidate)):
            break
        candidate += 100
    else:
        raise ValueError(tr("No free port found."))
    while True:
        value = str(int(port(label, str(candidate))))
        if host_available("host_check_port", bind, value):
            return value
        say("This port is occupied. Choose another port.")


def normalized_web_origin(value, scheme):
    value = value.strip()
    if "://" not in value:
        value = scheme + "://" + value
    try:
        parsed = urlsplit(value)
        if (
            parsed.scheme != scheme
            or not parsed.hostname
            or not valid_host(parsed.hostname)
            or parsed.username is not None
            or parsed.password is not None
            or parsed.port == 0
            or parsed.netloc.endswith(":")
            or parsed.path not in ("", "/")
            or parsed.query
            or parsed.fragment
            or "?" in value
            or "#" in value
        ):
            return None
        host = parsed.hostname
        if ":" in host:
            host = "[" + host + "]"
        port_number = parsed.port
        default_port = 443 if scheme == "https" else 80
        suffix = ":" + str(port_number) if port_number and port_number != default_port else ""
        return scheme + "://" + host + suffix
    except ValueError:
        return None


def browser_settings():
    listen = published_port("Local HTTP port", "127.0.0.1", 3200)
    origin = normalized_web_origin("localhost:" + listen, "http")
    if ask("Browser access", "local", ("local", "external")) == "external":
        origin = normalized_web_origin(
            ask(
                "Public HTTPS URL",
                valid=lambda value: bool(value and normalized_web_origin(value, "https")),
            ),
            "https",
        )
    settings = {
        "MP_CRM_HOST": urlsplit(origin).hostname,
        "HTTP_TRUSTED_ORIGIN": origin,
    }
    if listen != "3200":
        settings["HTTP_PORT"] = listen
    return settings


def project_settings(project, mode):
    database = project.replace("-", "_")
    settings = {
        "COMPOSE_PROJECT_NAME": project,
        "DB_NAME": database,
        "DB_USER": database,
        "DB_PASSWORD": token(),
        "REDIS_PASSWORD": token(),
        **browser_settings(),
    }
    if mode == "dev":
        # Docker assigns independent loopback ports to each development checkout.
        settings.update(POSTGRES_PORT="0", REDIS_PUBLISH_PORT="0")
    return settings


def write_env(stage, settings):
    path = stage / ".env"
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as out:
        for name, value in settings.items():
            out.write(env_line(name, value))
    require_private(path)


def production_configuration(root, state):
    config = json.loads(
        run(["docker", "compose", "config", "--format", "json"], cwd=root, capture=True)
    )
    services = config["services"]
    image = services["server"]["image"]
    application = {"server", "install", "proxy"}
    if "prepare" in services:
        application.add("prepare")
    if (
        config["name"] != state["project"]
        or set(services) != {"db", "redis"} | application
        or any(services[key]["image"] != image for key in application)
    ):
        raise ValueError("The Compose configuration does not match this installation.")
    (port,) = services["proxy"]["ports"]
    if port["host_ip"] != "127.0.0.1" or port["target"] != 8080:
        raise ValueError("Unexpected proxy binding.")
    if image != state["image"]:
        state["reference"] = updated_release(state, image)
        state["image"] = image
    return services["server"]["environment"]["HTTP_TRUSTED_ORIGIN"], int(port["published"])


def updated_release(state, image):
    # Compose can be updated by hand. Verify the new tag once without replacing
    # the operator's files or requiring the original image to remain on disk.
    repository, _, tag = image.rpartition(":")
    previous = state.get("reference", state["image"])
    if (
        state["mode"] != "prod"
        or state["phase"] != "ready"
        or repository != previous.partition("@")[0]
        or version_key(tag) < version_key(PINNED_COMPOSE_VERSION)
    ):
        raise ValueError("The Compose configuration does not match this installation.")
    if tag == PINNED_COMPOSE_VERSION and state["image"] == previous:
        return previous
    with tempfile.TemporaryDirectory() as temporary:
        reference = release_image(tag, Path(temporary), os.environ.get("MP_CRM_RELEASE_ASSETS"))
    if reference.partition("@")[0] != repository:
        raise ValueError("The Compose configuration does not match this installation.")
    return reference


def registration_state(origin, listen):
    # Probe the loopback proxy with the browser's Host header. A host TLS
    # terminator may still be private while the operator registers.
    connection = HTTPConnection("127.0.0.1", listen, timeout=10)
    try:
        connection.request("GET", "/api/web/iam/auth", headers={"Host": urlsplit(origin).netloc})
        response = connection.getresponse()
        if response.status == 200:
            state = json.load(response).get("state")
            if state in ("setup_required", "login_required"):
                return state
        raise ValueError("The application did not report its registration state.")
    finally:
        connection.close()


def prepare_start(root, state):
    configuration = production_configuration(root, state)
    if state["mode"] == "prod":
        acquire_image(state.get("reference", state["image"]), state["image"])
    return configuration


def start(root, state, configuration=None):
    origin, listen = configuration or prepare_start(root, state)
    say("Starting the application and checking installation.")
    run(
        ["bash", "scripts/dev/test-up.sh", "--no-build", "--wait", "--wait-timeout", "600"],
        cwd=root,
    )
    registration = registration_state(origin, listen)
    state["phase"] = "ready"
    store_state(root, state)
    say(tr("Browser address: {origin}", origin=origin))
    if urlsplit(origin).scheme == "https":
        say(tr("External proxy target: {upstream}", upstream=f"http://127.0.0.1:{listen}"))
    if registration == "setup_required":
        say("Open the site in your browser and register the first administrator.")


def state_file(root):
    return root / ".runtime" / "installation.json"


def store_state(root, state):
    path = state_file(root)
    path.parent.mkdir(mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        json.dump(state, out)
    os.replace(out.name, path)


def conflicting_environment():
    prefixes = (
        "MP_CRM_",
        "BOOTSTRAP_ADMIN_",
        "POSTGRES_",
        "COMPOSE_",
        "WEB_",
        "DB_",
        "REDIS_",
        "S3_",
        "HTTP_",
    )
    controls = {
        "MP_CRM_INSTALLER_DIR",
        "MP_CRM_SOURCE_REPOSITORY",
        "MP_CRM_RELEASE_ASSETS",
        "COMPOSE_PROGRESS",
        "COMPOSE_ANSI",
        "COMPOSE_PARALLEL_LIMIT",
    }
    return sorted(k for k in os.environ if k.startswith(prefixes) and k not in controls)


class ProjectBusy(ValueError):
    pass


@contextmanager
def project_lock(project):
    # Separate checkout directories can still target the same engine project.
    locks = Path(tempfile.gettempdir()) / f"mp-crm-install-{os.getuid()}"
    locks.mkdir(mode=0o700, exist_ok=True)
    if locks.is_symlink() or locks.stat().st_uid != os.getuid() or locks.stat().st_mode & 0o077:
        raise ValueError("Unsafe installer lock directory.")
    with (locks / project).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ProjectBusy(tr("Another installation is using this Compose project.")) from None
        yield


# A colon is forbidden in both Git ref names and release versions.
MANUAL_REF = ":"
MENU_REF_LIMIT = 6


def source_repository():
    repository = os.environ.get("MP_CRM_SOURCE_REPOSITORY", REPO)
    parsed = urlsplit(repository)
    if parsed.scheme in ("http", "https") and (parsed.username or parsed.password or parsed.query):
        raise ValueError("Use a source URL without embedded credentials or query parameters.")
    return repository


def recent_source_refs(repository, include_tags):
    namespaces = ["refs/heads"] + (["refs/tags"] if include_tags else [])
    # ls-remote advertises names and hashes but has no dates. Fetch only tip
    # metadata into a disposable bare repo to order remote and local refs alike.
    with tempfile.TemporaryDirectory() as temporary:
        directory = Path(repository)
        if not directory.is_dir():
            directory = Path(temporary)
            run(["git", "init", "--bare", "--quiet", directory])
            subprocess.run(
                [
                    "git",
                    "-C",
                    directory,
                    "fetch",
                    "--quiet",
                    "--depth=1",
                    "--no-tags",
                    "--filter=tree:0",
                    "--",
                    repository,
                    *(f"+{prefix}/*:{prefix}/*" for prefix in namespaces),
                ],
                check=True,
                timeout=20,
                stdin=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
            )
        listing = subprocess.check_output(
            [
                "git",
                "-C",
                directory,
                "for-each-ref",
                "--sort=refname",
                "--sort=-creatordate",
                "--format=%(refname)%09%(objecttype)%09%(*objecttype)",
                *namespaces,
            ],
            text=True,
            errors="replace",
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
    refs = []
    for line in listing.split("\n"):
        fields = line.split("\t")
        if len(fields) != 3:
            continue
        ref, object_type, target_type = fields
        if ref.isprintable() and (object_type == "commit" or target_type == "commit"):
            refs.append(ref)
    return refs


def short_source_ref(value):
    for prefix in ("refs/heads/", "refs/tags/"):
        if value.startswith(prefix):
            return value[len(prefix) :]
    return value


def revision_label(value):
    if value.startswith("refs/heads/"):
        return tr("Branch: {name}", name=short_source_ref(value))
    if value.startswith("refs/tags/"):
        return tr("Tag: {name}", name=short_source_ref(value))
    return tr("Revision: {version}", version=value)


def valid_source_ref(value):
    name = short_source_ref(value)
    if not name.isprintable() or name.startswith("-") or name == "HEAD":
        return False
    return (
        subprocess.run(
            ["git", "check-ref-format", "refs/heads/" + name],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        ).returncode
        == 0
    )


def source_version(mode):
    development = mode == "dev"
    recommended = "develop" if development else "main"
    manual_prompt = "Enter a branch name" if development else "Enter a branch name or tag"
    repository = source_repository()
    try:
        refs = recent_source_refs(repository, not development)
    except (OSError, subprocess.SubprocessError):
        say("Could not list Git branches and tags. Enter a revision manually.")
        return ask(manual_prompt, recommended, valid=valid_source_ref)
    default_ref = "refs/heads/" + recommended
    if default_ref in refs:
        refs.remove(default_ref)
        refs.insert(0, default_ref)
    items = [(ref, revision_label(ref)) for ref in refs[:MENU_REF_LIMIT]]
    items.append((MANUAL_REF, tr("Enter another value…")))
    default = items[0][0] if development or default_ref in refs else MANUAL_REF
    selected = choose(tr("Git branch" if development else "Source branch or tag"), items, default)
    if selected == MANUAL_REF:
        return ask(manual_prompt, valid=valid_source_ref)
    return selected


class NoPublishedRelease(ValueError):
    pass


def choose_version(mode):
    if mode in ("source", "dev"):
        return source_version(mode), None
    local = os.environ.get("MP_CRM_RELEASE_ASSETS") or None
    if local:
        evidence = json.loads((Path(local) / "release-artifact.json").read_text())
        version_key(evidence["version"])
        say(tr("Trusted local release kit: {version}", version=evidence["version"]))
        rows = [(evidence["version"], "")]
    else:
        listing = release("list")
        if not listing:
            raise NoPublishedRelease(
                "There are no published releases with an installation kit yet."
            )
        rows = [line.split() for line in listing.splitlines()]
    versions = dict(rows)
    stable = next((v for v, channel in rows if channel == "stable"), None)
    if not stable and not local:
        say(
            "There is no stable release yet. Enter an exact beta or preview version, or rerun with --source."
        )
    # Keep previews explicit even when the catalogue contains only one version.
    items = [("latest", tr("Latest stable ({version})", version=stable))] if stable else []
    for version, channel in rows:
        if version != stable:
            items.append((version, f"v{version}" + (f" ({channel})" if channel else "")))
        if len(items) == MENU_REF_LIMIT:
            break
    items.append((MANUAL_REF, tr("Enter another value…")))
    selection = choose(tr("Release version"), items, "latest" if stable else MANUAL_REF)
    if selection == MANUAL_REF:
        selection = ask(
            "Enter a release version", valid=lambda x: x.removeprefix("v") in versions
        ).removeprefix("v")
    return (stable if selection == "latest" else selection), local


def development_pins(root):
    manifest = json.loads((root / "package.json").read_text())
    runtime = manifest.get("devEngines", {}).get("runtime", {})
    pnpm = re.fullmatch(
        r"pnpm@([0-9]+\.[0-9]+\.[0-9]+)",
        manifest.get("packageManager", ""),
    )
    node = runtime.get("version", "")
    exact = r"[0-9]+\.[0-9]+\.[0-9]+"

    if (
        manifest.get("name") != "mp-crm"
        or not manifest.get("scripts", {}).get("setup:dev")
        or manifest.get("scripts", {}).get("dev") != "bash scripts/dev/test-up.sh --build"
        or runtime.get("name") != "node"
        or not re.fullmatch(exact, node)
        or not pnpm
    ):
        raise ValueError(tr("The selected checkout does not support this development installer."))

    return pnpm.group(1), node


def probe_version(command, root):
    try:
        result = subprocess.run(
            command,
            cwd=root,
            text=True,
            capture_output=True,
            check=True,
        )
        return result.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def prepend_tool_path(*directories):
    current = os.environ.get("PATH", "").split(os.pathsep)
    paths = [str(directory) for directory in directories]
    os.environ["PATH"] = os.pathsep.join(paths + [item for item in current if item not in paths])


def tool_consent(tool, version):
    if (
        ask(
            tr("Install or prepare {tool} {version} for this user?", tool=tool, version=version),
            "yes",
            ("yes", "no"),
        )
        != "yes"
    ):
        raise ValueError(tr("Development tool preparation was declined."))


def prepare_development_tools(root):
    pnpm, node = development_pins(root)

    pnpm_home = Path(
        os.environ.get("PNPM_HOME")
        or Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local/share"))) / "pnpm"
    )

    if probe_version(["pnpm", "--version"], root) != pnpm:
        tool_consent("pnpm", pnpm)
        with tempfile.TemporaryDirectory() as temporary:
            script = Path(temporary) / "install.sh"
            run(
                [
                    "curl",
                    "-fsSL",
                    "--proto",
                    "=https",
                    "https://get.pnpm.io/install.sh",
                    "-o",
                    script,
                ]
            )
            run(
                [
                    "env",
                    f"PNPM_VERSION={pnpm}",
                    f"PNPM_HOME={pnpm_home}",
                    "SHELL=/bin/bash",
                    "sh",
                    script,
                ],
                cwd=Path.home(),
            )

        os.environ["PNPM_HOME"] = str(pnpm_home)
        prepend_tool_path(pnpm_home / "bin", pnpm_home)

    if probe_version(["pnpm", "--version"], root) != pnpm:
        raise ValueError(tr("Cannot activate the pinned pnpm version."))

    if probe_version(["node", "--version"], root) != f"v{node}":
        tool_consent("Node.js", node)
        os.environ["PNPM_HOME"] = str(pnpm_home)
        prepend_tool_path(pnpm_home / "bin", pnpm_home)
        run(["pnpm", "shim", "add", "node"], cwd=root)

    if probe_version(["node", "--version"], root) != f"v{node}":
        raise ValueError(tr("Cannot activate the pinned Node.js runtime."))


def development_checkout(directory):
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"],
            cwd=directory,
            capture_output=True,
            text=True,
            check=True,
        )
        root = Path(result.stdout.strip()).resolve()
        manifest = json.loads((root / "package.json").read_text())
        if manifest.get("name") == "mp-crm":
            return root
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return None


def development_prepared(root, configured):
    say(tr("Development checkout: {root}", root=root))
    say("Preparation complete. No application services were started.")
    say("Open a new Bash terminal if the tool installation changed your PATH.")
    if configured:
        say("Run pnpm dev to initialize and start the development instance.")
    else:
        say("Rerun the development installer to configure an instance when needed.")


def configure_existing_development(root):
    marker = state_file(root)
    environment = root / ".env"

    if marker.is_file():
        state = json.loads(marker.read_text())
        if state["mode"] != "dev":
            raise ValueError(tr("This directory belongs to another installation mode."))

    prepare_development_tools(root)

    if environment.is_file():
        say("Existing instance configuration is preserved.")
        development_prepared(root, True)
        return

    if marker.exists() or (root / ".crm-options").exists():
        raise ValueError(tr("Incomplete existing configuration. Inspect it before continuing."))

    if ask("Configure a development instance?", "yes", ("yes", "no")) != "yes":
        development_prepared(root, False)
        return

    revision = run(["git", "rev-parse", "HEAD"], cwd=root, capture=True)

    with tempfile.TemporaryDirectory(prefix=".mp-crm-install-", dir=root.parent) as temporary:
        stage = Path(temporary) / "instance"
        stage.mkdir(mode=0o700)
        configure_instance(root, stage, "dev", revision, revision, None, existing=True)


def source_preflight():
    subprocess.run(
        [
            "bash",
            "-ec",
            'source "$1/install-menu.sh"; source "$1/install-host.sh"; host_prepare source',
            "host",
            TOOLS,
        ],
        pass_fds=(3,),
        check=True,
    )


def require_checkout_branch(root, branch):
    if not branch:
        return
    current = subprocess.run(
        ["git", "symbolic-ref", "--quiet", "HEAD"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if current.stdout.strip() != "refs/heads/" + branch:
        raise ValueError(tr("Existing checkout is not on the requested branch."))


def install(mode, branch=None, revision=None):
    if mode not in ("prod", "source", "dev"):
        raise ValueError("This directory belongs to another installation mode.")
    if branch:
        if not valid_source_ref("refs/heads/" + branch):
            raise ValueError(tr("Invalid source revision."))
        if mode == "prod":
            mode = "source"
    else:
        revision = None
    for key in conflicting_environment():
        os.environ.pop(key)

    root = Path(ask("Installation directory", str(Path.cwd()))).expanduser().absolute()

    if root.is_symlink() or root.is_file():
        raise ValueError("Choose a directory, without a symlink at the destination.")

    if mode == "dev":
        checkout = development_checkout(root)
        if checkout is not None and checkout == root.resolve():
            require_checkout_branch(checkout, branch)
            configure_existing_development(checkout)
            return

    if state_file(root).is_file():
        state = json.loads(state_file(root).read_text())

        if state.get("root") != str(root.resolve()) or not PROJECT.fullmatch(
            state.get("project", "")
        ):
            raise ValueError("This directory does not match the saved installation.")
        if mode == "prod" and state.get("mode") == "source":
            mode = "source"
        if state.get("mode") != mode or state.get("phase") not in ("ready", "start"):
            raise ValueError("This directory belongs to another installation mode.")
        require_checkout_branch(root, branch)
        say("Existing instance configuration is preserved.")
        if ask("Start/resume and check readiness?", "yes", ("yes", "no")) == "yes":
            with project_lock(state["project"]):
                start(root, state)
        return

    if root.exists() and any(root.iterdir()):
        raise ValueError("Destination is occupied.")

    if mode == "prod":
        distribution = ask("Installation source", "release", ("release", "source"))
        if distribution == "source":
            source_preflight()
            mode = "source"

    parent = root.parent
    while not parent.exists():
        parent = parent.parent

    if not parent.is_dir() or not os.access(parent, os.W_OK | os.X_OK):
        raise ValueError(tr("No permission to create the installation under {path}.", path=parent))

    with tempfile.TemporaryDirectory(prefix=".mp-crm-install-", dir=parent) as temporary:
        stage = Path(temporary) / "instance"
        stage.mkdir(mode=0o700)
        require_private(stage)
        configure_new(root, stage, mode, branch, revision)


def configure_new(root, stage, mode, branch=None, source_revision=None):
    try:
        version, assets = ("refs/heads/" + branch, None) if branch else choose_version(mode)
    except NoPublishedRelease as error:
        say(str(error))
        if ask("Build production from source instead?", "no", ("yes", "no")) != "yes":
            say("Cancelled.")
            return
        source_preflight()
        mode = "source"
        version, assets = choose_version(mode)
    revision = None
    if mode != "prod":
        while True:
            try:
                revision = clone_source(stage, version, source_revision)
                break
            except IncompatibleSource as error:
                if branch:
                    raise
                say(str(error))
            except subprocess.CalledProcessError:
                if branch:
                    raise
                # Git also exits nonzero for network, disk and permission errors.
                # Retry the menu only if the remote confirms the ref is missing.
                if not source_ref_missing(source_repository(), version):
                    raise
                say(
                    tr(
                        "{version} is unavailable. Select another branch or tag.",
                        version=short_source_ref(version),
                    )
                )
            version = source_version(mode)
    if mode == "dev":
        prepare_development_tools(stage)
        if ask("Configure a development instance?", "yes", ("yes", "no")) != "yes":
            root.parent.mkdir(parents=True, exist_ok=True)
            publish_tree(stage, root)
            development_prepared(root, False)
            return

    configure_instance(root, stage, mode, version, revision, assets)


def configure_instance(root, stage, mode, version, revision, assets, *, existing=False):
    with free_project(mode) as project:
        configure_project(root, stage, mode, version, revision, assets, project, existing=existing)


def configure_project(root, stage, mode, version, revision, assets, project, *, existing=False):
    settings = project_settings(project, mode)
    origin = settings["HTTP_TRUSTED_ORIGIN"]
    say(
        tr(
            "Directory: {root}\n{revision}\nBrowser address: {origin}",
            root=root,
            revision=revision_label(version),
            origin=origin,
        )
    )
    if urlsplit(origin).scheme == "https":
        upstream = "http://127.0.0.1:" + settings.get("HTTP_PORT", "3200")
        say(tr("External proxy target: {upstream}", upstream=upstream))
        say("Keep access private until you have registered the first administrator.")

    confirmation = "Prepare development instance?" if mode == "dev" else "Install and start?"
    if ask(confirmation, "yes", ("yes", "no")) != "yes":
        say("Cancelled.")
        return

    if mode == "prod":
        reference = release_image(version, stage, assets)
        repository = reference.partition("@")[0]
        use_data_directories(stage, repository, version)
        image = f"{repository}:{version}"
        settings.update(image_settings(repository, version))
    elif mode == "source":
        repository = f"{project}-production"
        image = f"{repository}:{revision}"
        build_production(stage, image, revision)
        # Keep the development manifest intact in the source checkout.
        compose = (stage / "deploy/go-production/compose.yaml").read_text()
        with (stage / "compose.yaml").open("x") as out:
            out.write(compose)
        settings["COMPOSE_FILE"] = "compose.yaml"
        if IMAGE_VARIABLES in compose:
            settings.update(image_settings(repository, revision))
        else:
            # Source revisions through alpha.3 require a single image variable.
            settings["MP_CRM_IMAGE"] = image

    write_env(stage, settings)
    if mode != "dev":
        state = {
            "phase": "start",
            "mode": mode,
            "project": project,
            "image": image,
            "root": str(root.resolve()),
        }
        if mode == "prod":
            state["reference"] = reference
        configuration = prepare_start(stage, state)
        store_state(stage, state)

    if existing:
        # A concurrent installer or a local edit must never be overwritten.
        os.link(stage / ".env", root / ".env")
    else:
        publish_tree(stage, root)

    if mode == "dev":
        development_prepared(root, True)
    else:
        start(root, state, configuration)


def build_production(stage, image, revision):
    product_version = json.loads((stage / "package.json").read_text())["version"]
    run(
        [
            "docker",
            "build",
            "--target",
            "production",
            "--build-arg",
            f"REVISION={revision}",
            "--build-arg",
            f"PRODUCT_VERSION={product_version}",
            "--label",
            f"org.opencontainers.image.version={product_version}",
            "-t",
            image,
            ".",
        ],
        cwd=stage,
    )


@contextmanager
def free_project(mode):
    base = "mp-crm-dev" if mode == "dev" else "mp-crm"
    for number in range(1, 10001):
        # Prepared development checkouts may not own Docker resources yet.
        project = (
            f"{base}-{secrets.token_hex(8)}"
            if mode == "dev"
            else base
            if number == 1
            else f"{base}-{number}"
        )
        try:
            with project_lock(project):
                if not host_available("host_check_project", project):
                    continue
                yield project
                return
        except ProjectBusy:
            continue
    raise ValueError(tr("No free Compose project name found."))


def require_private(path):
    if path.stat().st_mode & 0o077:
        raise ValueError(
            tr(
                "{path} does not enforce private Unix permissions. Choose a Linux filesystem directory.",
                path=path,
            )
        )


def source_ref_missing(repository, version):
    refs = (
        [version]
        if version.startswith(("refs/heads/", "refs/tags/"))
        else ["refs/heads/" + version, "refs/tags/" + version]
    )
    result = subprocess.run(
        ["git", "ls-remote", "--exit-code", "--refs", "--", repository, *refs],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        check=False,
    )
    return result.returncode == 2


class IncompatibleSource(ValueError):
    pass


def clone_source(stage, version, revision=None):
    if revision and (
        not re.fullmatch(r"[0-9a-f]{40}", revision) or not version.startswith("refs/heads/")
    ):
        raise ValueError("Invalid source revision.")
    repository = source_repository()
    if not valid_source_ref(version):
        raise ValueError("Invalid source revision.")
    name = short_source_ref(version)
    with tempfile.TemporaryDirectory(dir=stage.parent) as temp:
        checkout = Path(temp) / "checkout"
        checkout.mkdir(mode=0o700)
        # Runtime image users must be able to read tracked public source.
        run(
            [
                "git",
                "clone",
                "--single-branch",
                "--branch",
                name,
                "--",
                repository,
                checkout,
            ],
            umask=0o022,
        )
        if version.startswith("refs/tags/"):
            # clone --branch prefers a branch over a tag of the same name.
            # Fetch the fully qualified selection and detach at that tag.
            run(
                [
                    "git",
                    "fetch",
                    "--quiet",
                    "--no-tags",
                    "origin",
                    f"{version}:{version}",
                ],
                cwd=checkout,
            )
            run(
                ["git", "checkout", "--quiet", "--detach", version],
                cwd=checkout,
                umask=0o022,
            )
        elif version.startswith("refs/heads/"):
            head = subprocess.run(
                ["git", "symbolic-ref", "--quiet", "HEAD"],
                cwd=checkout,
                capture_output=True,
                text=True,
                check=False,
            )
            if head.stdout.strip() != version:
                raise IncompatibleSource(tr("Selected branch is no longer available."))
        if revision:
            # Keep source and downloaded installer modules on the same commit.
            run(["git", "fetch", "--quiet", "--no-tags", "origin", revision], cwd=checkout)
            run(
                ["git", "checkout", "--quiet", "-B", name, revision],
                cwd=checkout,
                umask=0o022,
            )
        if not all(
            (checkout / path).is_file()
            for path in (
                "deploy/go-dev/initialize.sh",
                "deploy/go-production/compose.yaml",
                "scripts/dev/test-up.sh",
                "docker-compose.yaml",
            )
        ):
            raise IncompatibleSource(
                tr(
                    "{version} does not support this installer. Select a compatible branch or tag.",
                    version=short_source_ref(version),
                )
            )
        revision = run(["git", "rev-parse", "HEAD"], cwd=checkout, capture=True)
        os.replace(checkout, stage)
        return revision


def local_image(reference, image):
    result = subprocess.run(
        ["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", image],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    if result.returncode:
        return False
    if reference not in (json.loads(result.stdout) or []):
        raise ValueError("The local Docker image does not match the verified release.")
    return True


def acquire_image(reference, image):
    # Never move an existing tag. A cached digest can supply a missing tag.
    if local_image(reference, image):
        return
    if image == reference or not local_image(reference, reference):
        try:
            run(["docker", "pull", reference])
        except subprocess.CalledProcessError:
            raise ValueError(
                "Cannot pull the pinned release image. Check registry access and platform support, "
                "or select a production build from source."
            ) from None
    if image != reference:
        run(["docker", "image", "tag", reference, image])
    if not local_image(reference, image):
        raise ValueError("The local Docker image does not match the verified release.")


def publish_tree(stage, root):
    root.parent.mkdir(parents=True, exist_ok=True)

    if not root.exists():
        os.rename(stage, root)
        return

    if root.is_symlink() or any(root.iterdir()):
        raise ValueError("Destination is occupied.")

    # Preserve the directory inode when it is the caller's working directory.
    moved = []
    try:
        for item in stage.iterdir():
            destination = root / item.name
            if destination.exists() or destination.is_symlink():
                raise ValueError("Destination is occupied.")
            os.rename(item, destination)
            moved.append(destination)
    except Exception:
        for item in reversed(moved):
            os.rename(item, stage / item.name)
        raise


if __name__ == "__main__":
    try:
        with open("/dev/tty", "w", buffering=1) as TTY, open("/dev/tty") as ANSWERS:
            install(sys.argv[1], *sys.argv[2:])
    except (
        OSError,
        EOFError,
        HTTPException,
        KeyError,
        ValueError,
        subprocess.CalledProcessError,
        KeyboardInterrupt,
    ) as error:
        print(tr("Installation stopped. {reason}", reason=tr(str(error))), file=sys.stderr)
        sys.exit(1)
