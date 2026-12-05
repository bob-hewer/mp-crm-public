"""Interactive instance setup. Compose and crm.sh own the service lifecycle."""

from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
import getpass
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import ssl
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from install_i18n import tr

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


def ask(label, default="", choices=(), secret=False, valid=None):
    if choices:
        return choose(tr(label), [(c, tr(c)) for c in choices], default)
    while True:
        prompt = tr(label)
        if default:
            prompt += f" [{default}]"
        if secret:
            answer = getpass.getpass(prompt + ": ", stream=TTY)
        else:
            TTY.write(prompt + ": ")
            TTY.flush()
            line = ANSWERS.readline()
            if not line:
                raise EOFError
            answer = line.rstrip("\r\n")
        value = answer or default
        if any(ord(c) < 32 or ord(c) == 127 for c in value):
            say("Control characters are unsupported.")
        elif valid and not valid(value):
            say("Invalid value. Please try again.")
        else:
            return value


def run(args, *, cwd=None, capture=False, data=None, umask=-1):
    result = subprocess.run(
        args,
        cwd=cwd,
        input=data,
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
    )
    if result.returncode == 2:
        return False
    if result.returncode:
        raise ValueError(result.stderr.strip() or tr("Docker preflight failed."))
    return True


def release(command, *args):
    return run([sys.executable, TOOLS / "release.py", command, *args], capture=True)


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


def valid_domain(value):
    domain = value.lower()
    if domain == "localhost":
        return True
    return (
        valid_host(domain)
        and "." in domain
        and not domain.endswith(".localhost")
        and domain.rsplit(".", 1)[1][0].isalpha()
    )


def valid_email(value):
    local, separator, domain = value.strip().lower().partition("@")
    atom = r"[a-z0-9!#$%&'*+/=?^_`{|}~-]+"
    return bool(
        separator
        and len(value.strip()) <= 254
        and re.fullmatch(rf"{atom}(?:\.{atom})*", local)
        and valid_host(domain)
        and "." in domain
        and re.fullmatch(r"[a-z]{2,63}", domain.rsplit(".", 1)[1])
    )


def port(label, default):
    return ask(
        label,
        default,
        valid=lambda x: x.isascii() and x.isdigit() and 0 < int(x) < 65536,
    )


def endpoint(value, schemes):
    try:
        parsed = urlsplit(value)
        return parsed.scheme in schemes and parsed.hostname and parsed.port != 0
    except ValueError:
        return False


def valid_redis_url(value):
    if not endpoint(value, ("redis", "rediss")):
        return False
    parsed = urlsplit(value)
    return (
        value == value.strip()
        and not parsed.query
        and not parsed.fragment
        and (parsed.path in ("", "/") or parsed.path[1:].isdigit())
    )


def valid_s3_endpoint(value):
    if not endpoint(value, ("http", "https")):
        return False
    parsed = urlsplit(value)
    return bool(
        valid_host(parsed.hostname)
        and parsed.username is None
        and parsed.password is None
        and not parsed.query
        and not parsed.fragment
    )


def published_port(label, bind, default, exclude=None):
    candidate = default
    while candidate <= 65535:
        if str(candidate) != exclude and host_available(
            "host_check_port", bind, str(candidate)
        ):
            break
        candidate += 100
    else:
        raise ValueError(tr("No free port found."))
    while True:
        value = str(int(port(label, str(candidate))))
        if value != exclude and host_available("host_check_port", bind, value):
            return value
        say("This port is occupied. Choose another port.")


def valid_https_origin(value):
    try:
        parsed = urlsplit(value)
        return bool(
            parsed.scheme == "https"
            and parsed.hostname
            and valid_host(parsed.hostname)
            and parsed.port != 0
            and not parsed.netloc.endswith(":")
            and parsed.username is None
            and parsed.password is None
            and value == "https://" + parsed.netloc
        )
    except ValueError:
        return False


def valid_docker_network(value):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", value):
        return False
    if value in ("bridge", "host", "none"):
        return False
    result = subprocess.run(
        ["docker", "network", "inspect", "--", value],
        capture_output=True,
        text=True,
    )
    if result.returncode:
        return False
    network = json.loads(result.stdout)[0]
    return network["Name"] == value and (
        network["Driver"] == "bridge"
        or (network["Driver"] == "overlay" and network["Attachable"])
    )


def valid_proxy_alias(value):
    return bool(
        re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", value)
        and value not in {
            "web", "app", "db", "redis", "install", "publisher",
            "restore", "worker", "db-tools", "vite",
        }
    )


def proxy_upstream(env, options):
    if "--development" in options or "--https" in options:
        return None
    if "--external-proxy-network" in options:
        return "http://" + env["MP_CRM_WEB_PROXY_ALIAS"] + ":3200"
    return "http://127.0.0.1:" + env["WEB_PORT"]


def network(env, options, mode):
    if mode != "dev":
        tls_mode = ask(
            "HTTPS termination",
            "bundled",
            ("bundled", "host-proxy", "docker-proxy"),
        )
        if tls_mode != "bundled":
            env["MP_CRM_AUTH_WEB_ORIGIN"] = ask(
                "Public HTTPS origin", valid=valid_https_origin
            )
            env["WEB_HOST"] = "127.0.0.1"
            if tls_mode == "host-proxy":
                env["WEB_PORT"] = published_port(
                    "Internal HTTP port", "127.0.0.1", 3200
                )
            else:
                env["WEB_PORT"] = "3200"
                env["MP_CRM_PROXY_NETWORK"] = ask(
                    "Existing Docker proxy network",
                    valid=valid_docker_network,
                )
                env["MP_CRM_WEB_PROXY_ALIAS"] = ask(
                    "Unique web proxy alias",
                    "mp-crm-web-" + secrets.token_hex(4),
                    valid=valid_proxy_alias,
                )
                options.append("--external-proxy-network")
            return "https"

    domain = ask(
        "Public domain or localhost for local use", "localhost", valid=valid_domain
    ).lower()
    local = domain == "localhost"
    bind = "127.0.0.1" if local else "0.0.0.0"
    tls = mode != "dev" or not local
    if local and tls:
        say(
            "Local production uses HTTPS. Caddy creates a local certificate. The HTTP port redirects to the HTTPS web port."
        )
    if not local:
        say(
            "Point your domain at this server and allow incoming HTTP and HTTPS connections."
        )
    listen = published_port("Web port", bind, (3443 if local else 443) if tls else 3200)
    env.update(WEB_HOST=bind, WEB_PORT=listen)
    scheme = "https" if tls else "http"
    suffix = "" if listen == ("443" if tls else "80") else ":" + listen
    env["MP_CRM_AUTH_WEB_ORIGIN"] = f"{scheme}://{domain}{suffix}"
    if tls:
        options.append("--https")
        env["MP_CRM_WEB_ADDRESS"] = domain
        env["WEB_HTTP_PORT"] = published_port(
            "HTTP redirect port", bind, 3080 if local else 80, listen
        )
    return scheme


def dependencies(env, options):
    db = ask("PostgreSQL", "bundled", ("bundled", "external"))
    cache = ask("Redis", "bundled", ("bundled", "external", "disabled"))
    if "external" in (db, cache) and ask(
        "Connect to an existing Docker data network?",
        "no",
        ("yes", "no"),
    ) == "yes":
        env["MP_CRM_DATA_NETWORK"] = ask(
            "Existing Docker data network",
            valid=lambda value: (
                value != env.get("MP_CRM_PROXY_NETWORK")
                and valid_docker_network(value)
            ),
        )
        options.append("--external-data-network")
    customize = (
        ask("Customize database and cache settings?", "no", ("yes", "no")) == "yes"
    )
    env.update(POSTGRES_DB="mp_crm", POSTGRES_USER="mp_crm_owner")
    if db == "external":
        say(
            "Use a dedicated empty PostgreSQL 18 database whose owner can create roles."
        )
        options.append("--external-postgres")
        env["MP_CRM_DATABASE_HOST"] = ask(
            "PostgreSQL hostname", valid=lambda x: valid_host(x) and x != "db"
        )
        env["MP_CRM_DATABASE_SSLMODE"] = ask(
            "Database TLS mode",
            "verify-full",
            ("verify-full", "require", "prefer", "disable"),
        )
        if env["MP_CRM_DATABASE_SSLMODE"] == "verify-full":
            env["MP_CRM_DATABASE_SSLROOTCERT"] = "system"
    if customize or db == "external":
        env["MP_CRM_DATABASE_PORT"] = port("PostgreSQL port", "5432")
        env["POSTGRES_DB"] = ask(
            "Database name",
            "mp_crm",
            valid=lambda x: 0 < len(x.encode()) <= 63
            and x not in ("template0", "template1"),
        )
        reserved_roles = (
            {"mp_crm_runtime", "mp_crm_publisher", "mp_crm_publisher_restore"}
            if db == "bundled"
            else set()
        )
        env["POSTGRES_USER"] = ask(
            "Database owner",
            "mp_crm_owner",
            valid=lambda x: 0 < len(x.encode()) <= 63
            and not x.startswith("pg_")
            and x not in reserved_roles,
        )
    if db == "external":
        env["POSTGRES_PASSWORD"] = ask(
            "Database owner password", secret=True, valid=bool
        )
    elif customize:
        env["POSTGRES_PASSWORD"] = (
            ask("Database owner password (Enter to generate)", secret=True) or token()
        )
    else:
        env["POSTGRES_PASSWORD"] = token()

    suffix = "_" + secrets.token_hex(6) if db == "external" else ""
    passwords = {env["POSTGRES_PASSWORD"]}
    for role, prompt in (
        ("runtime", "Runtime database password (Enter to generate)"),
        ("publisher", "Publisher database password (Enter to generate)"),
    ):
        prefix = f"MP_CRM_{role.upper()}_DATABASE_"
        env[prefix + "USER"] = "mp_crm_" + role + suffix
        password = (
            ask(prompt, secret=True, valid=lambda x: x not in passwords)
            if customize
            else ""
        )
        env[prefix + "PASSWORD"] = password or token()
        passwords.add(env[prefix + "PASSWORD"])

    if cache == "disabled":
        return db, cache
    if cache == "bundled":
        options.append("--cache")
        cache_port = port("Redis port", "6379") if customize else "6379"
        env["MP_CRM_REDIS_PORT"] = cache_port
        env["MP_CRM_CACHE_REDIS_URL"] = f"redis://redis:{cache_port}/0"
    else:
        env["MP_CRM_CACHE_REDIS_URL"] = ask(
            "Redis URL (hidden)", secret=True, valid=valid_redis_url
        )
    namespace = ""
    if customize:
        namespace = ask(
            "Redis namespace (optional)",
            valid=lambda x: not x
            or bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", x)),
        )
    # A dedicated Redis has its own network and storage. Shared Redis needs an
    # installation-specific key prefix even when the operator omits one.
    env["MP_CRM_CACHE_NAMESPACE"] = (
        "mp-crm-" + secrets.token_hex(12)
        if cache == "external" and not namespace
        else namespace
    )
    return db, cache


def storage(env):
    if ask("Connect external S3-compatible file storage?", "no", ("yes", "no")) == "no":
        return "local"
    env["MP_CRM_S3_ENDPOINT"] = ask("S3 endpoint", valid=valid_s3_endpoint)
    env["MP_CRM_S3_BUCKET"] = ask(
        "Private bucket dedicated to this instance",
        valid=lambda x: bool(x) and "/" not in x,
    )
    env["MP_CRM_S3_REGION"] = ask("Region", "us-east-1")
    env["MP_CRM_S3_ACCESS_KEY"] = ask("S3 access key", secret=True, valid=bool)
    env["MP_CRM_S3_SECRET_KEY"] = ask("S3 secret key", secret=True, valid=bool)
    env["MP_CRM_S3_SESSION_TOKEN"] = ask("S3 session token (optional)", secret=True)
    return "s3"


@dataclass
class Administrator:
    email: str
    username: str
    display_name: str
    password: str
    generated: bool


def account():
    email = ask("Administrator email", valid=valid_email).strip().lower()
    username = ask(
        "Login (at least 8 letters, digits, dots or underscores)",
        "administrator",
        valid=lambda x: re.fullmatch(r"[a-z][a-z0-9._]{7,253}", x.lower()),
    ).lower()
    display_name = ask(
        "Display name", tr("Administrator"), valid=lambda x: 1 <= len(x.strip()) <= 200
    ).strip()
    while True:
        password = ask(
            "Administrator password (14–1024 characters, Enter to generate)",
            secret=True,
            valid=lambda x: not x or 14 <= len(x) <= 1024,
        )
        if not password or password == ask("Confirm password", secret=True):
            break
        say("Passwords differ. Try again.")
    return Administrator(
        email,
        username,
        display_name,
        password or secrets.token_urlsafe(24),
        not password,
    )


def caddy_trust(root, origin):
    hostname = urlsplit(origin).hostname
    if (
        origin.startswith("https://")
        and "--https" in (root / ".crm-options").read_text().splitlines()
    ):
        try:
            local = ipaddress.ip_address(hostname).is_loopback
        except ValueError:
            local = hostname == "localhost" or hostname.endswith(".localhost")
        if local:
            certificate = run(
                [
                    "bash",
                    root / "deploy/crm.sh",
                    "compose",
                    "exec",
                    "-T",
                    "web",
                    "cat",
                    "/data/caddy/pki/authorities/local/root.crt",
                ],
                capture=True,
            )
            public_ca = root / ".runtime" / "caddy-root.crt"
            public_ca.write_text(certificate + "\n")
            say(
                tr(
                    "To trust this local HTTPS site in your browser, import its public CA certificate: {path}",
                    path=public_ca,
                )
            )
            if os.environ.get("WSL_DISTRO_NAME") and shutil.which("wslpath"):
                windows_path = subprocess.run(
                    ["wslpath", "-w", public_ca], capture_output=True, text=True
                )
                if windows_path.returncode == 0:
                    say(
                        tr(
                            "Windows certificate path (Current User → Trusted Root Certification Authorities): {path}",
                            path=windows_path.stdout.rstrip(),
                        )
                    )
            return ssl.create_default_context(cadata=certificate)
    return None


def ready(origin, context=None, cookie_name=None):
    paths = ["/__client_health", "/api/health/ready", "/"]
    if cookie_name:
        paths.append("/api/auth/session")
    for path in paths:
        for attempt in range(10):
            try:
                req = Request(
                    origin + path,
                    headers={
                        "Accept": "text/html" if path == "/" else "application/json"
                    },
                )
                with urlopen(req, timeout=5, context=context) as response:
                    if response.geturl().rstrip("/") != (origin + path).rstrip("/"):
                        raise ValueError("Unexpected redirect")
                    if path == "/api/auth/session":
                        cookies = response.headers.get_all("Set-Cookie", [])
                        if not any(
                            item.startswith(cookie_name + "=") for item in cookies
                        ):
                            raise ValueError(
                                "The public proxy routes to another instance"
                            )
                    elif path == "/":
                        if b"<html" not in response.read(65536).lower():
                            raise ValueError("Missing HTML entry point")
                    else:
                        health = json.loads(response.read(65536))
                        if not isinstance(health, dict):
                            raise ValueError("Unexpected health response")
                        if path == "/__client_health":
                            admitted = health.get("client") == "vue"
                        else:
                            admitted = (
                                health.get("checks", {}).get("database") == "ok"
                                and health.get("status") == "ok"
                            )
                        if not admitted:
                            raise ValueError("Unexpected health response")
                break
            except (OSError, ValueError):
                if attempt == 9:
                    raise ValueError(
                        tr(
                            "Cannot verify {url}. Check DNS, TLS, routing and crm.sh status.",
                            url=origin + path,
                        )
                    )
                time.sleep(2)


def state_file(root):
    return root / ".runtime" / "installation.json"


def store_state(root, state):
    path = state_file(root)
    path.parent.mkdir(mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        json.dump(state, out)
    os.replace(out.name, path)


def conflicting_environment():
    prefixes = ("MP_CRM_", "BOOTSTRAP_ADMIN_", "POSTGRES_", "COMPOSE_", "WEB_")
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
    if (
        locks.is_symlink()
        or locks.stat().st_uid != os.getuid()
        or locks.stat().st_mode & 0o077
    ):
        raise ValueError("Unsafe installer lock directory.")
    with (locks / project).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ProjectBusy(
                tr("Another installation is using this Compose project.")
            ) from None
        yield


def installed_settings(root):
    configuration = json.loads(
        run(
            ["bash", root / "deploy/crm.sh", "compose", "config", "--format", "json"],
            cwd=root,
            capture=True,
        )
    )
    project = configuration["name"]
    if not PROJECT.fullmatch(project):
        raise ValueError("Invalid installed Compose project name.")
    settings = configuration["services"]["app"]["environment"]
    return (
        project,
        settings["MP_CRM_AUTH_WEB_ORIGIN"],
        settings["MP_CRM_AUTH_COOKIE_NAME"],
    )


def pending_password(root):
    # A private handoff survives interruption between bootstrap and public readiness.
    # This file is outside both Compose settings and operational backups.
    return state_file(root).with_name("initial-password")


def start(root, state, credentials=None):
    crm = ["bash", root / "deploy/crm.sh"]
    pending = pending_password(root)
    if state["phase"] == "initialize":
        arguments = [state.get("email") or ask("Administrator email", valid=bool)]
        if "username" in state:
            arguments.extend([state["username"], state["display_name"]])
        if credentials:
            password = credentials.password
        elif pending.is_file():
            password = pending.read_text()
        else:
            password = ask(
                "Original initial password",
                secret=True,
                valid=lambda x: 14 <= len(x) <= 1024,
            )
        run(crm + ["initialize", *arguments], cwd=root, data=password + "\n")
        for key in ("email", "username", "display_name"):
            state.pop(key, None)
        state["phase"] = "verify"
        store_state(root, state)
    else:
        run(crm + ["start"], cwd=root)
    run(crm + ["check-services"], cwd=root)
    _, origin, cookie_name = installed_settings(root)
    if state.get("proxy_upstream") and state["phase"] != "ready":
        say(tr(
            "Configure your HTTPS proxy for {origin} to forward all requests to {upstream}.",
            origin=origin,
            upstream=state["proxy_upstream"],
        ))
        if ask("External proxy configured?", "no", ("yes", "no")) != "yes":
            say("Services are running. Rerun the same installer and select this directory to finish public readiness verification.")
            return
    ready(origin, caddy_trust(root, origin), cookie_name)
    state["phase"] = "ready"
    store_state(root, state)
    say(tr("Ready at {origin}\nInstance directory: {root}", origin=origin, root=root))
    say(
        "Run bash deploy/crm.sh status from that directory. Use stop or start to control the instance."
    )
    if state["mode"] == "dev":
        say(
            "Edit app/client for live reload. Rebuild with bash deploy/crm.sh reload /new/backup/path."
        )
    if pending.is_file():
        warning = tr(
            "SAVE YOUR ADMINISTRATOR PASSWORD NOW. IT WILL NOT BE SHOWN AGAIN."
        )
        bold = TTY.isatty() and "NO_COLOR" not in os.environ
        print(
            ("\033[1;93m" if bold else "")
            + "\n"
            + "=" * 68
            + "\n"
            + warning
            + "\n"
            + "=" * 68
            + ("\033[0m" if bold else ""),
            file=TTY,
        )
        print(pending.read_text(), file=TTY, flush=True)
        pending.unlink()


# A colon is forbidden in both Git ref names and release versions.
MANUAL_REF = ":"
MENU_REF_LIMIT = 6


def source_repository():
    repository = os.environ.get("MP_CRM_SOURCE_REPOSITORY", REPO)
    parsed = urlsplit(repository)
    if parsed.scheme in ("http", "https") and (
        parsed.username or parsed.password or parsed.query
    ):
        raise ValueError(
            "Use a source URL without embedded credentials or query parameters."
        )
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
        ).returncode
        == 0
    )


def source_version(mode):
    development = mode == "dev"
    recommended = "develop" if development else "main"
    manual_prompt = (
        "Enter a branch name" if development else "Enter a branch name or tag"
    )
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
    selected = choose(
        tr("Git branch" if development else "Source branch or tag"), items, default
    )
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
        from release import version_key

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
    items = (
        [("latest", tr("Latest stable ({version})", version=stable))] if stable else []
    )
    for version, channel in rows:
        if version != stable:
            items.append(
                (version, f"v{version}" + (f" ({channel})" if channel else ""))
            )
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
    server = root / "app/server"
    python = (server / ".python-version").read_text().strip()
    uv = re.search(
        r'^required-version = "==([0-9.]+)"$',
        (server / "pyproject.toml").read_text(),
        re.M,
    )
    pnpm = re.fullmatch(
        r"pnpm@([0-9]+\.[0-9]+\.[0-9]+)",
        manifest.get("packageManager", ""),
    )
    node = runtime.get("version", "")
    exact = r"[0-9]+\.[0-9]+\.[0-9]+"

    if (
        manifest.get("name") != "mp-crm"
        or not manifest.get("scripts", {}).get("setup:dev")
        or manifest.get("scripts", {}).get("dev")
        != "python3 deploy/install.py dev-start"
        or runtime.get("name") != "node"
        or not re.fullmatch(exact, node)
        or not re.fullmatch(exact, python)
        or not pnpm
        or not uv
        or not re.fullmatch(exact, uv.group(1))
    ):
        raise ValueError(
            tr("The selected checkout does not support this development installer.")
        )

    return pnpm.group(1), node, uv.group(1), python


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
    os.environ["PATH"] = os.pathsep.join(
        paths + [item for item in current if item not in paths]
    )


def tool_consent(tool, version):
    if ask(
        tr("Install or prepare {tool} {version} for this user?",
           tool=tool, version=version),
        "yes",
        ("yes", "no"),
    ) != "yes":
        raise ValueError(tr("Development tool preparation was declined."))


def prepare_development_tools(root):
    pnpm, node, uv, python = development_pins(root)

    pnpm_home = Path(
        os.environ.get("PNPM_HOME")
        or Path(
            os.environ.get(
                "XDG_DATA_HOME", str(Path.home() / ".local/share")
            )
        ) / "pnpm"
    )

    if probe_version(["pnpm", "--version"], root) != pnpm:
        tool_consent("pnpm", pnpm)
        with tempfile.TemporaryDirectory() as temporary:
            script = Path(temporary) / "install.sh"
            run([
                "curl", "-fsSL", "--proto", "=https",
                "https://get.pnpm.io/install.sh",
                "-o", script,
            ])
            run([
                "env",
                f"PNPM_VERSION={pnpm}",
                f"PNPM_HOME={pnpm_home}",
                "SHELL=/bin/bash",
                "sh", script,
            ], cwd=Path.home())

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

    if probe_version(["uv", "--version"], root).split()[:2] != ["uv", uv]:
        tool_consent("uv", uv)
        binary_dir = Path.home() / ".local/bin"
        with tempfile.TemporaryDirectory() as temporary:
            script = Path(temporary) / "install.sh"
            run([
                "curl", "-fsSL", "--proto", "=https",
                f"https://astral.sh/uv/{uv}/install.sh",
                "-o", script,
            ])
            run([
                "env", f"UV_INSTALL_DIR={binary_dir}", "sh", script,
            ], cwd=Path.home())

        prepend_tool_path(binary_dir)

    if probe_version(["uv", "--version"], root).split()[:2] != ["uv", uv]:
        raise ValueError(tr("Cannot activate the pinned uv version."))

    run(["uv", "python", "install", python], cwd=root / "app/server")

    say(tr(
        "Development tools ready: pnpm {pnpm}, Node.js {node}, uv {uv}, Python {python}.",
        pnpm=pnpm, node=node, uv=uv, python=python,
    ))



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
    say("Run pnpm setup:dev from the repository root.")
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

    with tempfile.TemporaryDirectory(
        prefix=".mp-crm-install-", dir=root.parent
    ) as temporary:
        stage = Path(temporary) / "instance"
        stage.mkdir(mode=0o700)
        configure_instance(
            root, stage, "dev", revision, revision, None, existing=True
        )


def install(mode):
    # Compose gives shell variables priority over .env. Keep other checkouts'
    # configuration out of this installer and all of its child processes.
    for key in conflicting_environment():
        os.environ.pop(key)
    if mode == "dev":
        current = development_checkout(Path.cwd())
        source = ask(
            "Development source",
            "existing" if current else "clone",
            ("existing", "clone"),
        )
        if source == "existing":
            directory = Path(ask(
                "Local checkout directory", str(current or Path.cwd())
            )).expanduser()
            root = development_checkout(directory)
            if root is None:
                raise ValueError(tr("Choose an existing MP CRM Git checkout."))
            configure_existing_development(root)
            return

    base = "mp-crm-dev" if mode == "dev" else "mp-crm-prod"
    directory = Path.home() / base
    number = 1
    while directory.exists():
        marker = state_file(directory)
        if marker.is_file() and json.loads(marker.read_text()).get("phase") != "ready":
            break
        number += 1
        directory = Path.home() / f"{base}-{number}"
    root = Path(ask("Installation directory", str(directory))).expanduser().absolute()
    if root.is_symlink() or root.is_file():
        raise ValueError("Choose a directory, without a symlink at the destination.")
    parent = root.parent
    while not parent.exists():
        parent = parent.parent
    if not parent.is_dir() or not os.access(parent, os.W_OK | os.X_OK):
        raise ValueError(
            tr("No permission to create the installation under {path}.", path=parent)
        )
    if state_file(root).is_file():
        state = json.loads(state_file(root).read_text())
        if state["mode"] != mode:
            raise ValueError("This directory belongs to another installation mode.")
        say(
            tr(
                "Existing instance at {root}, phase {phase}. Configuration and accounts are preserved.",
                root=root,
                phase=tr(state["phase"]),
            )
        )
        if mode == "dev":
            configure_existing_development(root)
            return
        if ask("Start/resume and check readiness?", "no", ("yes", "no")) == "yes":
            project, _, _ = installed_settings(root)
            with project_lock(project):
                start(root, state)
        return
    if root.exists() and any(root.iterdir()):
        raise ValueError(
            "Destination is occupied. Choose an empty directory or manage the existing instance with crm.sh."
        )
    # Stage on the destination filesystem, without creating the requested
    # directory until confirmation. Cancellation discards the entire checkout.
    with tempfile.TemporaryDirectory(prefix=".mp-crm-install-", dir=parent) as temp:
        stage = Path(temp) / "instance"
        stage.mkdir(mode=0o700)
        require_private(stage)
        configure_new(root, stage, mode)


def configure_new(root, stage, mode):
    try:
        version, assets = choose_version(mode)
    except NoPublishedRelease as error:
        say(str(error))
        if ask("Build production from source instead?", "no", ("yes", "no")) != "yes":
            say("Cancelled.")
            return
        # A release installation only checked image dependencies. Get consent
        # for any missing source-build tools before listing branches and tags.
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
        mode = "source"
        version, assets = choose_version(mode)
    revision = None
    if mode != "prod":
        while True:
            try:
                revision = clone_source(stage, version)
                break
            except IncompatibleSource as error:
                say(str(error))
            except subprocess.CalledProcessError:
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
            os.rename(stage, root)
            development_prepared(root, False)
            return

    configure_instance(root, stage, mode, version, revision, assets)


def configure_instance(root, stage, mode, version, revision, assets, *, existing=False):
    env = {
        "MP_CRM_ENV": "development" if mode == "dev" else "production",
        "MP_CRM_AUTH_COOKIE_NAME": "mp_crm_" + secrets.token_hex(8),
    }
    options = ["--development"] if mode == "dev" else []
    network(env, options, mode)
    db, cache = dependencies(env, options)
    credentials = account()
    files = storage(env)
    say(
        tr(
            "Directory: {root}\n{revision}\nBrowser address: {origin}\nPostgreSQL: {db}, Redis: {cache}, files: {files}\nAdministrator: {email} ({username}, {display_name})",
            root=root,
            revision=revision_label(version),
            origin=env["MP_CRM_AUTH_WEB_ORIGIN"],
            db=tr(db),
            cache=tr(cache),
            files=tr(files),
            email=credentials.email,
            username=credentials.username,
            display_name=credentials.display_name,
        )
    )
    if db == "external":
        say(
            tr(
                "PostgreSQL target: {host}:{port}, database {db}, owner {owner}, TLS {tls}",
                host=env["MP_CRM_DATABASE_HOST"],
                port=env["MP_CRM_DATABASE_PORT"],
                db=env["POSTGRES_DB"],
                owner=env["POSTGRES_USER"],
                tls=env["MP_CRM_DATABASE_SSLMODE"],
            )
        )
    if cache == "external":
        redis = urlsplit(env["MP_CRM_CACHE_REDIS_URL"])
        say(
            tr(
                "Redis target: {host}:{port}",
                host=redis.hostname,
                port=redis.port or 6379,
            )
        )
    upstream = proxy_upstream(env, options)
    if upstream:
        say(tr("External proxy target: {upstream}", upstream=upstream))
    if env.get("MP_CRM_DATA_NETWORK"):
        say(tr("External data network: {name}", name=env["MP_CRM_DATA_NETWORK"]))
    if files == "s3":
        say(
            tr(
                "S3 target: {endpoint}, bucket {bucket}, region {region}",
                endpoint=env["MP_CRM_S3_ENDPOINT"],
                bucket=env["MP_CRM_S3_BUCKET"],
                region=env["MP_CRM_S3_REGION"],
            )
        )
    confirmation = "Prepare development instance?" if mode == "dev" else "Install and start?"
    if ask(confirmation, "yes", ("yes", "no")) != "yes":
        say("Cancelled.")
        return
    with free_project(mode) as project:
        env["COMPOSE_PROJECT_NAME"] = project
        prepare(
            root,
            stage,
            project,
            mode,
            version,
            revision,
            assets,
            options,
            env,
            credentials,
            existing=existing,
        )


@contextmanager
def free_project(mode):
    base = "mp-crm-dev" if mode == "dev" else "mp-crm"
    for number in range(1, 10001):
        # Prepared development checkouts may not own Docker resources yet.
        project = (
            f"{base}-{secrets.token_hex(8)}"
            if mode == "dev"
            else base if number == 1 else f"{base}-{number}"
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


def write_env(stage, env):
    path = stage / ".env"
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w") as out:
        require_private(path)
        out.writelines(env_line(key, value) for key, value in env.items())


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
    )
    return result.returncode == 2


class IncompatibleSource(ValueError):
    pass


def clone_source(stage, version):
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
            )
            if head.stdout.strip() != version:
                raise IncompatibleSource(tr("Selected branch is no longer available."))
        if not (checkout / "deploy/install-main.sh").is_file():
            raise IncompatibleSource(
                tr(
                    "{version} predates interactive installation. Select a compatible branch or tag.",
                    version=short_source_ref(version),
                )
            )
        revision = run(["git", "rev-parse", "HEAD"], cwd=checkout, capture=True)
        os.replace(checkout, stage)
        return revision


def acquire_image(reference):
    present = subprocess.run(
        ["docker", "image", "inspect", reference],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    if present.returncode:
        try:
            run(["docker", "pull", reference])
        except subprocess.CalledProcessError:
            raise ValueError(
                "Cannot pull the pinned release image. Check registry access and platform support, "
                "or select a production build from source."
            ) from None


def prepare(
    root, stage, project, mode, version, revision, assets, options, env,
    credentials, *, existing=False
):
    root.parent.mkdir(parents=True, exist_ok=True)
    state = {
        "phase": "initialize",
        "mode": mode,
        "email": credentials.email,
        "username": credentials.username,
        "display_name": credentials.display_name,
    }
    upstream = proxy_upstream(env, options)
    if upstream:
        state["proxy_upstream"] = upstream
    if mode == "prod":
        bundle = stage / ".runtime" / "releases" / version
        bundle.mkdir(parents=True)
        image = (
            release("unpack", version, assets, bundle)
            if assets
            else release("fetch", version, bundle)
        )
        acquire_image(image)
        run(["bash", bundle / "deploy/crm.sh", "link-release", stage])
    else:
        image = (
            f"{project}-development:local"
            if mode == "dev"
            else f"{project}-production:{revision}"
        )
        if mode == "source":
            product_version = json.loads((stage / "package.json").read_text())[
                "version"
            ]
            tags = run(["git", "tag", "--points-at", "HEAD"], cwd=stage, capture=True)
            release_build = int("v" + product_version in tags.splitlines())
            run(
                [
                    "docker",
                    "build",
                    "--target",
                    "production",
                    "--build-arg",
                    f"MP_CRM_RELEASE_BUILD={release_build}",
                    "--label",
                    f"org.opencontainers.image.version={product_version}",
                    "--label",
                    f"org.opencontainers.image.revision={revision}",
                    "-t",
                    image,
                    ".",
                ],
                cwd=stage,
            )
    if mode != "prod":
        env["MP_CRM_IMAGE"] = image
    if mode == "dev":
        state["language"] = os.environ.get("INSTALL_LANGUAGE", "en")
    write_env(stage, env)
    (stage / ".crm-options").write_text("".join(option + "\n" for option in options))
    store_state(stage, state)
    if credentials.generated:
        fd = os.open(
            pending_password(stage), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600
        )
        with os.fdopen(fd, "w") as out:
            out.write(credentials.password)
    if existing:
        publish_local_configuration(stage, root)
    else:
        os.rename(stage, root)

    if mode == "dev":
        development_prepared(root, True)
    else:
        start(root, state, credentials)


def publish_local_configuration(stage, root):
    # Publish only newly generated files, never replace checkout contents.
    runtime = root / ".runtime"
    if runtime.is_symlink():
        raise ValueError(tr("Unsafe local runtime directory."))
    runtime.mkdir(mode=0o700, exist_ok=True)
    require_private(runtime)

    created = []
    try:
        for relative in (
            ".crm-options",
            ".runtime/initial-password",
            ".runtime/installation.json",
            ".env",
        ):
            source = stage / relative
            if source.is_file():
                destination = root / relative
                os.link(source, destination)
                created.append(destination)
    except OSError:
        for destination in reversed(created):
            destination.unlink()
        raise



def dev_start():
    global TTY, ANSWERS
    root = Path(__file__).resolve().parents[1]
    marker = state_file(root)
    crm = ["bash", root / "deploy/crm.sh"]

    if not marker.is_file():
        run(crm + ["--development", "start"], cwd=root)
        return

    state = json.loads(marker.read_text())
    if state["mode"] != "dev":
        raise ValueError(tr("This directory belongs to another installation mode."))

    if state["phase"] == "ready" and not pending_password(root).is_file():
        run(crm + ["--development", "start"], cwd=root)
        return

    os.environ.setdefault("INSTALL_LANGUAGE", state.get("language", "en"))
    for key in conflicting_environment():
        os.environ.pop(key)

    project, _, _ = installed_settings(root)

    with project_lock(project):
        state = json.loads(marker.read_text())
        with open("/dev/tty", "w", buffering=1) as terminal, open("/dev/tty") as answers:
            TTY, ANSWERS = terminal, answers
            start(root, state)


if __name__ == "__main__":
    try:
        if sys.argv[1] == "dev-start":
            dev_start()
        else:
            with open("/dev/tty", "w", buffering=1) as TTY, open("/dev/tty") as ANSWERS:
                install(sys.argv[1])
    except (
        OSError,
        EOFError,
        ValueError,
        subprocess.CalledProcessError,
        KeyboardInterrupt,
    ) as error:
        print(
            tr("Installation stopped. {reason}", reason=tr(str(error))), file=sys.stderr
        )
        sys.exit(1)
