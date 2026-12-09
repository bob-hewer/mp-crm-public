"""Interactive instance setup. Compose and crm.sh own the service lifecycle."""

import base64
import hashlib
import hmac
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
import shlex
import shutil
import ssl
import subprocess
import sys
import tempfile
import termios
import time
from urllib.parse import quote, unquote, urlsplit
from urllib.request import Request, urlopen

from install_i18n import tr

TOOLS = Path(__file__).resolve().parent
REPO = "https://github.com/bob-hewer/mp-crm-public.git"
PROJECT = re.compile(r"[a-z0-9][a-z0-9_-]{0,47}")
INVALID_BOOTSTRAP_EMAIL = 65  # mp-crm-install rejected a new administrator email.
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
        suffix = (
            ":" + str(port_number)
            if port_number and port_number != default_port
            else ""
        )
        return scheme + "://" + host + suffix
    except ValueError:
        return None


def valid_docker_network(value):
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



def choose_network(label):
    names = run(
        ["docker", "network", "ls", "--format", "{{.Name}}"],
        capture=True,
    ).splitlines()

    items = [
        (name, name)
        for name in sorted(set(names))
        if valid_docker_network(name)
    ]

    if not items:
        raise ValueError(tr("No suitable existing Docker networks."))

    default = items[0][0] if len(items) == 1 else None
    return choose(tr(label), items, default)


def automatic_port(bind, default, exclude=None):
    for candidate in range(default, 65536):
        if str(candidate) != exclude and host_available(
            "host_check_port", bind, str(candidate)
        ):
            return str(candidate)
    raise ValueError(tr("No free port found."))


def network(env, options, mode):
    if mode == "dev":
        scheme = ask("Public protocol", "http", ("http", "https"))
    else:
        scheme = "https"
        say("Public protocol: HTTPS (required in production).")

    default = (
        "https://localhost:3443"
        if scheme == "https"
        else "http://localhost:3200"
    )

    origin = normalized_web_origin(
        ask(
            "Public URL",
            default,
            valid=lambda value: bool(normalized_web_origin(value, scheme)),
        ),
        scheme,
    )
    env["MP_CRM_AUTH_WEB_ORIGIN"] = origin

    proxy = ask(
        "Reverse proxy",
        "bundled",
        ("bundled", "external"),
    )

    if proxy == "external":
        placement = ask(
            "Reverse proxy location", "docker", ("docker", "host")
        )
        proxy = placement + "-proxy"

    if proxy == "docker-proxy":
        env.update(
            WEB_HOST="127.0.0.1",
            WEB_PORT="3200",
            MP_CRM_WEB_PROXY_ALIAS=env["COMPOSE_PROJECT_NAME"] + "-web",
        )
        options.append("--external-proxy-network")
        return "http://" + env["MP_CRM_WEB_PROXY_ALIAS"] + ":3200"

    if proxy == "host-proxy":
        env["WEB_HOST"] = "127.0.0.1"
        env["WEB_PORT"] = automatic_port("127.0.0.1", 3200)
        return "http://127.0.0.1:" + env["WEB_PORT"]

    parsed = urlsplit(origin)
    host = parsed.hostname
    try:
        local = ipaddress.ip_address(host).is_loopback
    except ValueError:
        local = host == "localhost" or host.endswith(".localhost")

    bind = "127.0.0.1" if local else "0.0.0.0"
    listen = str(parsed.port or (443 if scheme == "https" else 80))

    if not host_available("host_check_port", bind, listen):
        raise ValueError(
            tr("The requested web port is occupied. Choose another URL or reverse proxy.")
        )

    env.update(WEB_HOST=bind, WEB_PORT=listen)

    if scheme == "https":
        options.append("--https")
        env["MP_CRM_WEB_ADDRESS"] = (
            "[" + host + "]" if ":" in host else host
        )
        env["WEB_HTTP_PORT"] = automatic_port(
            bind, 3080 if local else 80, listen
        )

    return None



def valid_service_host(value):
    if not valid_host(value) or value.lower() == "localhost":
        return False

    try:
        address = ipaddress.ip_address(value)
        return not address.is_loopback and not address.is_unspecified
    except ValueError:
        return True


@dataclass(repr=False)
class DatabaseAdministrator:
    username: str
    password: str


def database_administrator():
    say(
        "Enter the PostgreSQL cluster administrator that can create a database and roles. These credentials are used only during setup."
    )
    return DatabaseAdministrator(
        ask("PostgreSQL cluster administrator", "postgres", valid=bool),
        ask("PostgreSQL cluster administrator password", secret=True),
    )


def dependencies(env, options, *, single_owner=False):
    db = ask("PostgreSQL", "bundled", ("bundled", "external"))
    pg_docker = False
    redis_docker = False
    database_admin = None

    if db == "external":
        options.append("--external-postgres")
        pg_docker = ask(
            "PostgreSQL location", "docker", ("docker", "host")
        ) == "docker"

    cache = ask("Redis", "bundled", ("bundled", "external", "disabled"))
    if cache == "external":
        redis_docker = ask(
            "Redis location", "docker", ("docker", "host")
        ) == "docker"

    if pg_docker or redis_docker:
        options.append("--external-data-network")

    if (
        "--external-proxy-network" in options
        or "--external-data-network" in options
    ):
        env["MP_CRM_EXTERNAL_NETWORK"] = choose_network(
            "Existing external Docker network"
        )
        say(
            "All selected external Docker services must already be attached to this network. Use their service names or network aliases below."
        )

    if db == "external":
        host = ask(
            "PostgreSQL hostname",
            "postgres" if pg_docker else "host.docker.internal",
            valid=lambda value: valid_service_host(value) and value != "db",
        )

        env["DB_HOST" if single_owner else "MP_CRM_DATABASE_HOST"] = host
        env["DB_PORT" if single_owner else "MP_CRM_DATABASE_PORT"] = port(
            "PostgreSQL port", "5432"
        )

        if pg_docker or host.lower() == "host.docker.internal":
            env["MP_CRM_DATABASE_SSLMODE"] = "disable"
        else:
            env["MP_CRM_DATABASE_SSLMODE"] = "verify-full"
            env["MP_CRM_DATABASE_SSLROOTCERT"] = "system"
        if single_owner:
            env["DB_NAME"] = ask("PostgreSQL database", "mp_crm", valid=bool)
            env["DB_USER"] = ask("PostgreSQL database login", "mp_crm", valid=bool)
            env["DB_PASSWORD"] = ask("PostgreSQL database login password", secret=True, valid=bool)
        else:
            database_admin = database_administrator()

    if cache == "external":
        redis_host = ask(
            "Redis hostname",
            "redis" if redis_docker else "host.docker.internal",
            valid=valid_service_host,
        )

        redis_port = port("Redis port", "6379")
        redis_password = ask("Redis password (Enter if none)", secret=True)

        scheme = (
            "redis"
            if redis_docker or redis_host.lower() == "host.docker.internal"
            else "rediss"
        )

        auth = (
            ":" + quote(redis_password, safe="") + "@"
            if redis_password
            else ""
        )
        host = "[" + redis_host + "]" if ":" in redis_host else redis_host

        if single_owner and scheme == "redis":
            env.update(REDIS_HOST=redis_host, REDIS_PORT=redis_port, REDIS_PASSWORD=redis_password)
        else:
            env["MP_CRM_CACHE_REDIS_URL"] = f"{scheme}://{auth}{host}:{redis_port}/0"

    instance_id = secrets.token_hex(8)
    suffix = "_" + instance_id if db == "external" else ""

    if single_owner:
        if db == "bundled":
            env.update(DB_NAME="mp_crm", DB_USER="mp_crm", DB_PASSWORD=token())
    else:
        env.update(
            POSTGRES_DB="mp_crm" + suffix,
            POSTGRES_USER="mp_crm_owner" + suffix,
            POSTGRES_PASSWORD=token(),
            MP_CRM_RUNTIME_DATABASE_USER="mp_crm_runtime" + suffix,
            MP_CRM_RUNTIME_DATABASE_PASSWORD=token(),
            MP_CRM_PUBLISHER_DATABASE_USER="mp_crm_publisher" + suffix,
            MP_CRM_PUBLISHER_DATABASE_PASSWORD=token(),
        )

    if cache == "bundled":
        options.append("--cache")
        if single_owner:
            env.update(REDIS_HOST="redis", REDIS_PORT="6379", REDIS_PASSWORD=token())
        else:
            env["MP_CRM_CACHE_REDIS_URL"] = "redis://redis:6379/0"
        if not single_owner:
            env["MP_CRM_CACHE_NAMESPACE"] = ""

    elif cache == "external" and not single_owner:
        env["MP_CRM_CACHE_NAMESPACE"] = "mp-crm-" + instance_id

    return db, cache, database_admin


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


def ask_administrator_email():
    def has_mailbox_parts(value):
        local, _, domain = value.strip().partition("@")
        return bool(local and domain)

    return ask("Administrator email", valid=has_mailbox_parts).strip().lower()


def account():
    email = ask_administrator_email()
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
    prefixes = (
        "MP_CRM_", "BOOTSTRAP_ADMIN_", "POSTGRES_", "COMPOSE_", "WEB_",
        "DB_", "REDIS_", "S3_",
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


def installed_configuration(root):
    return json.loads(
        run(
            ["bash", root / "deploy/crm.sh", "compose", "config", "--format", "json"],
            cwd=root,
            capture=True,
        )
    )
def installed_settings(root):
    configuration = installed_configuration(root)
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


def show_access(root, origin, state, password=None):
    pending = pending_password(root)
    if pending.is_file():
        password = pending.read_text()
    rows = [(tr("Browser URL"), origin), (tr("Instance directory"), str(root))]
    if state.get("proxy_upstream"):
        rows.append((tr("Reverse proxy upstream"), state["proxy_upstream"]))
    for key, label in (
        ("email", "Administrator email"),
        ("username", "Administrator login"),
        ("display_name", "Administrator name"),
    ):
        if state.get(key):
            rows.append((tr(label), state[key]))
    if password is not None:
        rows.append((tr("Administrator password"), password))
    else:
        rows.append((tr("Administrator password"), tr("Your existing CRM password is unchanged.")))
    width = max(len(label) for label, _ in rows)
    lines = ["", tr("CRM access"), ""]
    if password is not None:
        lines.extend([
            tr("SAVE YOUR ADMINISTRATOR PASSWORD NOW. IT WILL NOT BE SHOWN AGAIN."),
            "",
        ])
    lines.extend(f"{label:<{width}} │ {value}" for label, value in rows)
    lines.append("")
    # Open the controlling terminal explicitly: redirected stdout/stderr and the
    # general message stream must never receive administrator credentials.
    descriptor = None
    try:
        descriptor = os.open("/dev/tty", os.O_WRONLY | os.O_NOCTTY)
        if not os.isatty(descriptor):
            raise OSError("Not a terminal")
        data = ("\n".join(lines) + "\n").encode("utf-8")
        while data:
            written = os.write(descriptor, data)
            if not written:
                raise OSError("Terminal write failed")
            data = data[written:]
        termios.tcdrain(descriptor)
    except (OSError, termios.error):
        raise ValueError(tr(
            "Cannot display CRM access in the terminal. Rerun the installer in an interactive terminal."
        )) from None
    finally:
        if descriptor is not None:
            os.close(descriptor)
    if pending.is_file():
        pending.unlink()


def scram_verifier(password):
    # PostgreSQL accepts a SCRAM verifier in CREATE ROLE. Do not send the
    # generated owner's plaintext password in a SQL statement.
    salt = secrets.token_bytes(16)
    iterations = 4096
    salted = hashlib.pbkdf2_hmac(
        "sha256", password.encode("ascii"), salt, iterations
    )
    client = hmac.digest(salted, b"Client Key", "sha256")
    stored = hashlib.sha256(client).digest()
    server = hmac.digest(salted, b"Server Key", "sha256")

    def encoded(value):
        return base64.b64encode(value).decode("ascii")

    return (
        f"SCRAM-SHA-256${iterations}:{encoded(salt)}"
        f"${encoded(stored)}:{encoded(server)}"
    )


def external_connection_error(service, result):
    # libpq/redis-cli errors can contain credentials or server-supplied text.
    # Classify them, but never copy their output to the terminal or logs.
    detail = ((result.stderr or "") + "\n" + (result.stdout or "")).lower()
    if any(message in detail for message in (
        "could not translate host name", "name does not resolve",
        "name or service not known", "temporary failure in name resolution",
    )):
        reason = tr(
            "The hostname does not resolve. Check the service name or network alias and attach the external Docker service to the selected network."
        )
    elif any(message in detail for message in (
        "password authentication failed", "no password supplied", "wrongpass", "noauth", "auth failed",
    )):
        reason = tr("Authentication failed. Check the service administrator/login and password.")
    elif "no pg_hba.conf entry" in detail:
        reason = tr("PostgreSQL access rules reject this connection. Allow the selected Docker network and check the TLS settings.")
    elif any(message in detail for message in (
        "certificate verify failed", "ssl error", "server does not support ssl",
    )):
        reason = tr("TLS verification failed. Check the service certificate and trusted certificate authority.")
    elif result.returncode in (124, 137, 143) or any(message in detail for message in (
        "connection refused", "connection timed out", "timeout expired", "network is unreachable",
    )):
        reason = tr("The service is unreachable. Check its hostname, port, listener and Docker network.")
    else:
        reason = tr("The check failed. Check Docker access, the tool image, service address and credentials.")
    return tr("{service} check failed. {reason}", service=service, reason=reason)


def check_database_administrator(crm, root, database_admin):
    query = (
        "SELECT current_setting('server_version_num'), rolsuper, rolcreatedb, "
        "rolcreaterole FROM pg_roles WHERE rolname=current_user"
    )
    result = subprocess.run(
        crm + [
            "compose", "run", "--rm", "--no-deps", "-T",
            "-e", "PGCONNECT_TIMEOUT=8", "-e", "PGDATABASE=postgres",
            "-e", "PGUSER=" + database_admin.username,
            "db-tools", "sh", "-ec",
            'IFS= read -r PGPASSWORD; export PGPASSWORD; '
            'exec psql -X -w -qAt -v ON_ERROR_STOP=1 -c "$1"',
            "sh", query,
        ],
        cwd=root,
        input=database_admin.password + "\n",
        capture_output=True,
        text=True,
    )
    if result.returncode:
        raise ValueError(external_connection_error("PostgreSQL", result))
    fields = result.stdout.strip().split("|")
    if len(fields) != 4 or not fields[0].isdigit():
        raise ValueError(tr("PostgreSQL returned an unexpected readiness response."))
    if not 180000 <= int(fields[0]) < 190000:
        raise ValueError(tr("This release requires PostgreSQL 18. Choose a supported cluster before continuing."))
    if fields[1] != "t" and fields[2:] != ["t", "t"]:
        raise ValueError(tr("The PostgreSQL setup login needs SUPERUSER or both CREATEDB and CREATEROLE. Use the cluster administrator, not an existing CRM login."))


@contextmanager
def preflight_network(configuration):
    # Compose run creates the default network even though it removes its own
    # container. Remove only a newly created, unused network belonging to this
    # project, so a failed preflight does not reserve the installation name.
    default = configuration.get("networks", {}).get("default", {})
    name = default.get("name")
    existed = True
    if name and not default.get("external"):
        existed = subprocess.run(
            ["docker", "network", "inspect", name],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ).returncode == 0
    try:
        yield
    finally:
        if name and not existed:
            result = subprocess.run(
                ["docker", "network", "inspect", name],
                capture_output=True, text=True,
            )
            if result.returncode == 0:
                networks = json.loads(result.stdout)
                labels = networks[0].get("Labels") or {}
                if (
                    labels.get("com.docker.compose.project") == configuration["name"]
                    and labels.get("com.docker.compose.network") == "default"
                    and not networks[0].get("Containers")
                ):
                    subprocess.run(
                        ["docker", "network", "rm", name],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    )


def check_external_services(root, database_admin=None, *, env_file=None, options=()):
    selected = list(options)
    saved = root / ".crm-options"
    if saved.is_file():
        selected.extend(saved.read_text().splitlines())
    crm = ["bash", root / "deploy/crm.sh"]
    if env_file is not None:
        crm.extend(("--env-file", env_file))
    crm.extend(options)
    configuration = json.loads(run(
        crm + ["compose", "--profile", "cache", "--profile", "tools", "config", "--format", "json"],
        cwd=root, capture=True,
    ))
    services = configuration["services"]
    cache = services["app"]["environment"]
    redis_url = cache.get("MP_CRM_CACHE_REDIS_URL", "")
    redis_host = cache.get("MP_CRM_CACHE_REDIS_HOST", "")
    external_redis = (redis_url or redis_host) and "--cache" not in selected
    external_owner = (
        "--external-postgres" in selected
        and "--transition" in services.get("install", {}).get("command", [])
    )
    if database_admin is None and not external_owner and not external_redis:
        return
    say("Checking external services before downloading or building the application image.")
    with preflight_network(configuration):
        if database_admin is not None:
            settings = services["db-tools"]["environment"]
            say(tr("Checking {service} at {host}:{port}.", service="PostgreSQL", host=settings["PGHOST"], port=settings["PGPORT"]))
            check_database_administrator(crm, root, database_admin)
            say("PostgreSQL connection and setup permissions are ready.")
        if external_owner:
            result = subprocess.run(
                crm + ["compose", "run", "--rm", "--no-deps", "-T", "db-tools", "psql",
                       "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", """
                SELECT current_setting('server_version_num')::integer / 10000 = 18
                    AND has_database_privilege(current_database(), 'CREATE')
                    AND has_schema_privilege(current_schema(), 'USAGE')
                    AND has_schema_privilege(current_schema(), 'CREATE')
                """], cwd=root, capture_output=True, text=True,
            )
            if result.returncode:
                raise ValueError(external_connection_error("PostgreSQL", result))
            if result.stdout.strip() != "t":
                raise ValueError(tr("Use a dedicated PostgreSQL 18 database and a login allowed to create schemas and CRM objects."))
        if external_redis:
            endpoint = urlsplit(redis_url)
            host = endpoint.hostname if redis_url else redis_host
            port = endpoint.port or 6379 if redis_url else cache["MP_CRM_CACHE_REDIS_PORT"]
            password = unquote(endpoint.password or "") if redis_url else cache["MP_CRM_CACHE_REDIS_PASSWORD"]
            say(tr("Checking {service} at {host}:{port}.", service="Redis", host=host, port=port))
            arguments = ["--raw", "-e", "-h", host, "-p", str(port)]
            if endpoint.username:
                arguments.extend(("--user", unquote(endpoint.username)))
            if endpoint.scheme == "rediss":
                arguments.extend(("--tls", "--sni", host, "--cacert", "/etc/ssl/certs/ca-certificates.crt"))
            # Reuse db-tools' exact networks and host gateway, and the existing
            # Redis image pin. The temporary override contains no credentials.
            with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as override:
                json.dump({"services": {"db-tools": {"image": services["redis"]["image"]}}}, override)
                override.flush()
                result = subprocess.run(
                    crm + [
                        "--override", override.name,
                        "compose", "run", "--rm", "--no-deps", "-T",
                        "db-tools", "sh", "-ec",
                        'IFS= read -r REDISCLI_AUTH; '
                        'if [ -n "$REDISCLI_AUTH" ]; then export REDISCLI_AUTH; '
                        'else unset REDISCLI_AUTH; fi; '
                        'exec timeout 10 redis-cli "$@" PING',
                        "sh", *arguments,
                    ],
                    cwd=root,
                    input=password + "\n",
                    capture_output=True, text=True,
                )
            if (
                result.returncode or result.stdout.strip() != "PONG"
                or "auth failed" in result.stderr.lower()
            ):
                raise ValueError(external_connection_error("Redis", result))
            say("Redis connection and authentication are ready.")


def provision_database(root, state, database_admin=None):
    if state["phase"] != "provision":
        return

    configuration = installed_configuration(root)
    settings = configuration["services"]["install"]["environment"]

    owner = settings["MP_CRM_DATABASE_USER"]
    database = settings["MP_CRM_DATABASE_NAME"]
    owner_password = settings["MP_CRM_DATABASE_PASSWORD"]

    crm = [
        "bash", root / "deploy/crm.sh",
        "compose", "run", "--rm", "--no-deps", "-T",
        "-e", "PGCONNECT_TIMEOUT=8",
    ]

    def probe(query, maintenance=False):
        command = list(crm)
        if maintenance:
            command.extend(("-e", "PGDATABASE=postgres"))
        result = subprocess.run(
            command + [
                "db-tools", "psql", "-X", "-w", "-qAt",
                "-v", "ON_ERROR_STOP=1", "-c", query,
            ],
            cwd=root,
            capture_output=True,
            text=True,
        )
        return result.returncode == 0 and result.stdout.strip() == "t"

    owned = """
        SELECT pg_get_userbyid(datdba) = current_user
        FROM pg_database WHERE datname=current_database()
    """

    if not probe(owned):
        known_owner = probe(
            "SELECT rolcreaterole AND NOT rolsuper "
            "FROM pg_roles WHERE rolname=current_user",
            maintenance=True,
        )

        say("Creating a dedicated PostgreSQL database and owner.")
        if database_admin is None:
            database_admin = database_administrator()
            check_database_administrator(
                ["bash", root / "deploy/crm.sh"], root, database_admin
            )

        sql = r"""
\getenv verifier MP_CRM_NEW_OWNER_VERIFIER

SELECT current_setting('server_version_num')::int
       BETWEEN 180000 AND 189999 AS supported \gset
\if :supported
\else
SELECT 1 / 0;
\endif

SELECT NOT EXISTS (
    SELECT 1 FROM pg_database WHERE datname=:'database'
) AS database_available \gset
\if :database_available
\else
SELECT 1 / 0;
\endif

\if :known_owner
\else
CREATE ROLE :"owner" LOGIN CREATEROLE NOSUPERUSER NOCREATEDB
    PASSWORD :'verifier';
\endif

SELECT rolsuper AS is_superuser
FROM pg_roles WHERE rolname=current_user \gset
\if :is_superuser
\else
GRANT :"owner" TO CURRENT_USER WITH SET TRUE;
\endif

CREATE DATABASE :"database" OWNER :"owner" TEMPLATE template0;
SET ROLE :"owner";
REVOKE CONNECT ON DATABASE :"database" FROM PUBLIC;
RESET ROLE;
"""

        command = crm + [
            "-e", "PGDATABASE=postgres",
            "-e", "PGUSER=" + database_admin.username,
            "db-tools", "sh", "-ec",
            'IFS= read -r PGPASSWORD; export PGPASSWORD; '
            'IFS= read -r MP_CRM_NEW_OWNER_VERIFIER; '
            'export MP_CRM_NEW_OWNER_VERIFIER; '
            'exec psql -X -w -q -v ON_ERROR_STOP=1 "$@"',
            "sh",
            "-v", "owner=" + owner,
            "-v", "database=" + database,
            "-v", "known_owner=" + ("true" if known_owner else "false"),
        ]

        result = subprocess.run(
            command,
            cwd=root,
            input=database_admin.password + "\n" + scram_verifier(owner_password) + "\n" + sql,
            capture_output=True,
            text=True,
        )

        if result.returncode:
            raise ValueError(
                external_connection_error("PostgreSQL", result)
                + " " + tr("Database or role creation failed. Rerun the installer to retry with the saved configuration.")
            )

        if not probe(owned):
            raise ValueError(tr("Cannot verify the generated database owner."))

    state["phase"] = "initialize"
    store_state(root, state)
    say("Dedicated PostgreSQL database is ready.")


def start(root, state, credentials=None, *, database_admin=None):
    provision_database(root, state, database_admin)
    crm = ["bash", root / "deploy/crm.sh"]
    pending = pending_password(root)
    password = None
    if state["phase"] == "initialize":
        arguments = [state.get("email") or ask_administrator_email()]
        if "username" in state:
            arguments.extend([state["username"], state["display_name"]])
        if credentials:
            password = credentials.password
        elif pending.is_file():
            password = pending.read_text()
        else:
            password = ask(
                "CRM administrator password chosen during setup",
                secret=True,
                valid=lambda x: 14 <= len(x) <= 1024,
            )
        while True:
            try:
                run(crm + ["initialize", *arguments], cwd=root, data=password + "\n")
                break
            except subprocess.CalledProcessError as error:
                if error.returncode != INVALID_BOOTSTRAP_EMAIL:
                    raise
            say("The application rejected the administrator email. Enter a different address.")
            arguments[0] = state["email"] = ask_administrator_email()
            # Service startup can fail after bootstrap commits. Resume must use
            # the address from the latest attempt that could create the account.
            store_state(root, state)
        state["phase"] = "verify"
        store_state(root, state)
    else:
        run(crm + ["start"], cwd=root)
    run(crm + ["check-services"], cwd=root)
    _, origin, cookie_name = installed_settings(root)
    if state.get("proxy_upstream") and state["phase"] != "ready":
        say(tr(
            "Configure your reverse proxy for {origin} to forward all requests to {upstream}.",
            origin=origin,
            upstream=state["proxy_upstream"],
        ))
        say("Update and reload the proxy configuration, then check the public URL.")
        action = choose(
            tr("Public URL verification"),
            [
                ("check", tr("Check public URL now")),
                ("later", tr("Finish verification later")),
            ],
            "check",
        )
        if action == "later":
            command = "pnpm dev" if state["mode"] == "dev" else "bash deploy/install-prod.sh"
            say(tr(
                "Services are running. To finish verification, run:\ncd {root} && {command}",
                root=shlex.quote(str(root)),
                command=command,
            ))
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
            "Edit app/client for live reload. Rebuild with pnpm dev:reload."
        )
    if state.get("web_setup"):
        say("Open the site in your browser and register the first administrator.")
    else:
        show_access(root, origin, state, password)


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
        if marker.is_file() and state["phase"] == "provision":
            project, _, _ = installed_settings(root)
            with project_lock(project):
                provision_database(root, state)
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
        cwd=root, capture_output=True, text=True,
    )
    if current.stdout.strip() != "refs/heads/" + branch:
        raise ValueError(tr("Existing checkout is not on the requested branch."))


def install(mode, branch=None, revision=None):
    if branch:
        if not valid_source_ref("refs/heads/" + branch):
            raise ValueError(tr("Invalid source revision."))
        if mode == "prod":
            mode = "source"
    else:
        revision = None
    for key in conflicting_environment():
        os.environ.pop(key)

    root = Path(
        ask("Installation directory", str(Path.cwd()))
    ).expanduser().absolute()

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

        if mode == "prod" and state["mode"] == "source":
            mode = "source"

        if state["mode"] != mode:
            raise ValueError("This directory belongs to another installation mode.")

        require_checkout_branch(root, branch)
        say(tr(
            "Existing instance at {root}, phase {phase}. Configuration and accounts are preserved.",
            root=root,
            phase=tr(state["phase"]),
        ))

        if mode == "dev":
            configure_existing_development(root)
            return

        action = (
            "Start this instance and check its public URL?"
            if state["phase"] == "ready"
            else "Continue this installation from the saved step?"
        )
        if ask(action, "yes", ("yes", "no")) == "yes":
            project, _, _ = installed_settings(root)
            with project_lock(project):
                start(root, state)
        return

    if root.exists() and any(root.iterdir()):
        raise ValueError(
            "Destination is occupied. Choose an empty directory or manage the existing instance with crm.sh."
        )

    if mode == "prod":
        distribution = ask("Installation source", "release", ("release", "source"))
        if distribution == "source":
            source_preflight()
            mode = "source"

    parent = root.parent
    while not parent.exists():
        parent = parent.parent

    if not parent.is_dir() or not os.access(parent, os.W_OK | os.X_OK):
        raise ValueError(
            tr("No permission to create the installation under {path}.", path=parent)
        )

    with tempfile.TemporaryDirectory(
        prefix=".mp-crm-install-", dir=parent
    ) as temporary:
        stage = Path(temporary) / "instance"
        stage.mkdir(mode=0o700)
        require_private(stage)
        configure_new(root, stage, mode, branch, revision)


def configure_new(root, stage, mode, branch=None, source_revision=None):
    try:
        version, assets = (
            ("refs/heads/" + branch, None) if branch else choose_version(mode)
        )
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
        configure_project(
            root, stage, mode, version, revision, assets, project, existing=existing
        )


def configure_project(root, stage, mode, version, revision, assets, project, *, existing=False):
    release_image = stage_release(stage, version, assets) if mode == "prod" else None
    compose_file = (root if existing else stage) / "compose.yaml"
    single_owner = compose_file.is_file() and "--transition" in compose_file.read_text()
    origin_key = "MP_CRM_URL" if single_owner else "MP_CRM_AUTH_WEB_ORIGIN"
    env = {
        "COMPOSE_PROJECT_NAME": project,
        "MP_CRM_ENV": "development" if mode == "dev" else "production",
        "MP_CRM_AUTH_COOKIE_NAME": "mp_crm_" + secrets.token_hex(8),
    }
    options = ["--development"] if mode == "dev" else []
    upstream = network(env, options, mode)
    if single_owner:
        env[origin_key] = env.pop("MP_CRM_AUTH_WEB_ORIGIN")
    db, cache, database_admin = dependencies(env, options, single_owner=single_owner)
    files = storage(env)
    credentials = None if single_owner else account()
    if single_owner:
        for key in ("ENDPOINT", "BUCKET", "REGION", "ACCESS_KEY", "SECRET_KEY"):
            env["S3_" + key] = env.pop("MP_CRM_S3_" + key, "")
        if not env.get("MP_CRM_S3_SESSION_TOKEN"):
            env.pop("MP_CRM_S3_SESSION_TOKEN", None)
        for key in ("HOST", "PORT", "PASSWORD"):
            env.setdefault("REDIS_" + key, "")
    say(
        tr(
            "Directory: {root}\n{revision}\nBrowser address: {origin}\nPostgreSQL: {db}, Redis: {cache}, files: {files}",
            root=root,
            revision=revision_label(version),
            origin=env[origin_key],
            db=tr(db),
            cache=tr(cache),
            files=tr(files),
        )
    )
    if credentials is not None:
        say(tr("Administrator: {email} ({username}, {display_name})", email=credentials.email,
               username=credentials.username, display_name=credentials.display_name))
    if db == "external":
        say(
            tr(
                "PostgreSQL target: {host}:{port}, database {db}, owner {owner}, TLS {tls}",
                host=env["DB_HOST" if single_owner else "MP_CRM_DATABASE_HOST"],
                port=env["DB_PORT" if single_owner else "MP_CRM_DATABASE_PORT"],
                db=env["DB_NAME" if single_owner else "POSTGRES_DB"],
                owner=env["DB_USER" if single_owner else "POSTGRES_USER"],
                tls=env["MP_CRM_DATABASE_SSLMODE"],
            )
        )
    if cache == "external":
        redis = urlsplit(env.get("MP_CRM_CACHE_REDIS_URL", ""))
        say(
            tr(
                "Redis target: {host}:{port}",
                host=redis.hostname or env["REDIS_HOST"],
                port=env.get("REDIS_PORT") or redis.port or 6379,
            )
        )
    if upstream:
        say(tr("External proxy target: {upstream}", upstream=upstream))
    if env.get("MP_CRM_EXTERNAL_NETWORK"):
        say(tr(
            "External Docker network: {name}",
            name=env["MP_CRM_EXTERNAL_NETWORK"],
        ))
    if files == "s3":
        prefix = "S3_" if single_owner else "MP_CRM_S3_"
        say(
            tr(
                "S3 target: {endpoint}, bucket {bucket}, region {region}",
                endpoint=env[prefix + "ENDPOINT"],
                bucket=env[prefix + "BUCKET"],
                region=env[prefix + "REGION"],
            )
        )
    confirmation = "Prepare development instance?" if mode == "dev" else "Install and start?"
    if ask(confirmation, "yes", ("yes", "no")) != "yes":
        say("Cancelled.")
        return
    if db == "bundled":
        env["DB_HOST" if single_owner else "MP_CRM_DATABASE_HOST"] = project + "-internal-db"
        if single_owner:
            env["DB_PORT"] = "5432"

    if cache == "bundled":
        if single_owner:
            env["REDIS_HOST"] = f"{project}-internal-redis"
        else:
            env["MP_CRM_CACHE_REDIS_URL"] = f"redis://{project}-internal-redis:6379/0"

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
        upstream=upstream,
        database_admin=database_admin,
        release_image=release_image,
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
    deployment = []
    database = []
    redis = []
    storage = []
    for key, value in env.items():
        if key.startswith((
            "DB_", "POSTGRES_", "MP_CRM_DATABASE_",
            "MP_CRM_RUNTIME_DATABASE_", "MP_CRM_PUBLISHER_DATABASE_",
        )):
            group = database
        elif key.startswith(("REDIS_", "MP_CRM_CACHE_", "MP_CRM_REDIS_")):
            group = redis
        elif key.startswith(("S3_", "MP_CRM_S3_")):
            group = storage
        else:
            group = deployment
        group.append(env_line(key, value))

    groups = (deployment, database, redis, storage)
    path = stage / ".env"
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w") as out:
        require_private(path)
        out.write("\n".join("".join(group) for group in groups if group))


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


def clone_source(stage, version, revision=None):
    if revision and (
        not re.fullmatch(r"[0-9a-f]{40}", revision)
        or not version.startswith("refs/heads/")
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
            )
            if head.stdout.strip() != version:
                raise IncompatibleSource(tr("Selected branch is no longer available."))
        if revision:
            # Keep source and downloaded installer modules on the same commit.
            run(["git", "fetch", "--quiet", "--no-tags", "origin", revision], cwd=checkout)
            run(
                ["git", "checkout", "--quiet", "-B", name, revision],
                cwd=checkout, umask=0o022,
            )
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


def stage_release(stage, version, assets):
    bundle = stage / ".runtime" / "releases" / version
    bundle.mkdir(parents=True)
    image = (
        release("unpack", version, assets, bundle)
        if assets
        else release("fetch", version, bundle)
    )
    if "--transition" in (bundle / "compose.yaml").read_text():
        for item in bundle.iterdir():
            item.rename(stage / item.name)
        bundle.rmdir()
        bundle.parent.rmdir()
    else:
        run(["bash", bundle / "deploy/crm.sh", "link-release", stage])
    return image


def prepare(
    root, stage, project, mode, version, revision, assets, options, env,
    credentials, *, existing=False, upstream=None, database_admin=None, release_image=None
):
    root.parent.mkdir(parents=True, exist_ok=True)
    state = {
        "phase": "start" if credentials is None else (
            "provision" if "--external-postgres" in options else "initialize"
        ),
        "mode": mode,
    }
    if credentials is not None:
        state.update(email=credentials.email, username=credentials.username, display_name=credentials.display_name)
    if upstream:
        state["proxy_upstream"] = upstream
    if mode == "prod":
        image = release_image or stage_release(stage, version, assets)
    else:
        image = (
            f"{project}-development:local"
            if mode == "dev"
            else f"{project}-production:{revision}"
        )
    if credentials is None:
        env["MP_CRM_IMAGE"], env["MP_CRM_IMAGE_TAG"] = (
            (image.partition("@")[0], version) if mode == "prod" else image.rsplit(":", 1)
        )
        overlays = ("https", "external-proxy-network", "external-data-network", "development", "external-postgres")
        env["COMPOSE_FILE"] = ":".join([
            "compose.yaml",
            *(f"compose.{option.removesuffix('-network')}.yaml" for option in overlays if "--" + option in options),
        ])
        if "--cache" in options:
            env["COMPOSE_PROFILES"] = "cache"
        state["web_setup"] = True
    elif mode != "prod":
        env["MP_CRM_IMAGE"] = image
    if mode == "dev":
        state["language"] = os.environ.get("INSTALL_LANGUAGE", "en")
    write_env(stage, env)
    (stage / ".crm-options").write_text("".join(option + "\n" for option in options))
    store_state(stage, state)
    if credentials is not None and credentials.generated:
        fd = os.open(
            pending_password(stage), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600
        )
        with os.fdopen(fd, "w") as out:
            out.write(credentials.password)
    if (
        "--external-postgres" in options
        or ((env.get("MP_CRM_CACHE_REDIS_URL") or env.get("REDIS_HOST")) and "--cache" not in options)
    ):
        if existing:
            check_external_services(
                root, database_admin, env_file=stage / ".env", options=options
            )
        else:
            check_external_services(stage, database_admin)
    if mode == "prod":
        acquire_image(image)
        if credentials is None:
            run(["docker", "image", "tag", image, f"{env['MP_CRM_IMAGE']}:{env['MP_CRM_IMAGE_TAG']}"])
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
    if existing:
        publish_local_configuration(stage, root)
    else:
        publish_tree(stage, root)

    if mode == "dev":
        provision_database(root, state, database_admin)
        development_prepared(root, True)
    else:
        start(root, state, credentials, database_admin=database_admin)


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
                install(sys.argv[1], *sys.argv[2:])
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
