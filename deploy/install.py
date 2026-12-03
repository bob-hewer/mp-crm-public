"""Interactive instance setup. Compose and crm.sh own the service lifecycle."""

from contextlib import contextmanager
import fcntl
import getpass
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import ssl
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

TOOLS = Path(__file__).resolve().parent
REPO = "https://github.com/bob-hewer/mp-crm-public.git"
PROJECT = re.compile(r"[a-z0-9][a-z0-9_-]{0,47}")
TTY = None
ANSWERS = None


def say(message):
    print(message, file=TTY, flush=True)


def ask(label, default="", choices=(), secret=False, valid=None):
    while True:
        prompt = label
        if choices:
            prompt += " (" + "/".join(choices) + ")"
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
        if choices and value not in choices:
            say("Select one of the listed choices.")
        elif any(ord(c) < 32 or ord(c) == 127 for c in value):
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


def host_check(name, *args):
    subprocess.run(
        [
            "bash",
            "-c",
            'source "$1"; shift; "$@"',
            "host",
            str(TOOLS / "install-host.sh"),
            name,
            *args,
        ],
        check=True,
        pass_fds=(3,),
    )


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


def valid_ip(value):
    try:
        ipaddress.ip_address(value)
        return "%" not in value
    except ValueError:
        return False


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


def valid_origin(value, scheme):
    if not endpoint(value, (scheme,)):
        return False
    parsed = urlsplit(value)
    return bool(
        valid_host(parsed.hostname)
        and parsed.username is None
        and parsed.password is None
        and parsed.netloc
        and value == f"{scheme}://{parsed.netloc}"
    )


def network(env, options, mode):
    place = ask("Deployment location", "local", ("local", "server"))
    transports = ("http", "proxy", "caddy") if mode == "dev" else ("caddy", "proxy")
    if mode != "dev":
        say(
            "Production authentication requires HTTPS. Choose Caddy or an existing HTTPS proxy."
        )
    transport = ask("Public transport", transports[0], transports)
    bind = ask(
        "Listen IP address",
        "127.0.0.1" if place == "local" or transport == "proxy" else "0.0.0.0",
        valid=valid_ip,
    )
    https_port = "3443" if place == "local" else "443"
    listen = port("Published web port", https_port if transport == "caddy" else "3200")
    host_check("host_check_port", bind, listen)
    env.update(WEB_HOST=f"[{bind}]" if ":" in bind else bind, WEB_PORT=listen)
    scheme = "http" if transport == "http" else "https"
    domain = ask(
        "Browser hostname or domain",
        "localhost" if place == "local" else "",
        valid=valid_host,
    )
    default_port = "80" if scheme == "http" else "443"
    public_port = default_port if transport == "proxy" else listen
    address = f"[{domain}]" if ":" in domain else domain
    origin = ask(
        "Public browser origin",
        f"{scheme}://{address}"
        + (f":{public_port}" if public_port != default_port else ""),
        valid=lambda x: valid_origin(x, scheme),
    )
    env["MP_CRM_AUTH_WEB_ORIGIN"] = origin
    if transport == "caddy":
        options.append("--https")
        tls_host = urlsplit(origin).hostname
        env["MP_CRM_WEB_ADDRESS"] = f"[{tls_host}]" if ":" in tls_host else tls_host
        redirect = port(
            "Published HTTP challenge/redirect port",
            "3080" if place == "local" else "80",
        )
        if redirect == listen:
            raise ValueError("Caddy requires two distinct published ports.")
        host_check("host_check_port", bind, redirect)
        env["WEB_HTTP_PORT"] = redirect
    return transport


def dependencies(env, options):
    db = ask("PostgreSQL", "bundled", ("bundled", "external"))
    suffix = secrets.token_hex(6)
    if db == "external":
        say(
            "Use a dedicated empty PostgreSQL 18 database and an owner with role provisioning privileges."
        )
        options.append("--external-postgres")
        env["MP_CRM_DATABASE_HOST"] = ask(
            "PostgreSQL hostname", valid=lambda x: valid_host(x) and x != "db"
        )
        env["MP_CRM_DATABASE_PORT"] = port("PostgreSQL port", "5432")
        tls = ask(
            "Database TLS mode",
            "verify-full",
            ("verify-full", "require", "prefer", "disable"),
        )
        env["MP_CRM_DATABASE_SSLMODE"] = tls
        if tls == "verify-full":
            env["MP_CRM_DATABASE_SSLROOTCERT"] = "system"
        env["POSTGRES_DB"] = ask("Database name", "mp_crm")
        env["POSTGRES_USER"] = ask("Database owner", "mp_crm_owner")
        env["POSTGRES_PASSWORD"] = ask(
            "Database owner password", secret=True, valid=bool
        )
    else:
        env.update(
            POSTGRES_DB="mp_crm",
            POSTGRES_USER="mp_crm_owner",
            POSTGRES_PASSWORD=token(),
        )
    for role in ("runtime", "publisher"):
        prefix = f"MP_CRM_{role.upper()}_DATABASE_"
        env[prefix + "USER"] = f"mp_crm_{role}" + (
            "_" + suffix if db == "external" else ""
        )
        env[prefix + "PASSWORD"] = token()
    cache = ask("Redis", "disabled", ("disabled", "bundled", "external"))
    if cache == "external":
        env["MP_CRM_CACHE_REDIS_URL"] = ask(
            "Redis URL (hidden)",
            secret=True,
            valid=valid_redis_url,
        )
    if cache == "bundled":
        options.append("--cache")
        env["MP_CRM_CACHE_REDIS_URL"] = "redis://redis:6379/0"
    storage = ask("Attachment storage", "local", ("local", "s3"))
    if storage == "s3":
        env["MP_CRM_S3_ENDPOINT"] = ask("S3 endpoint", valid=valid_s3_endpoint)
        env["MP_CRM_S3_BUCKET"] = ask(
            "Private bucket dedicated to this instance",
            valid=lambda x: bool(x) and "/" not in x,
        )
        env["MP_CRM_S3_REGION"] = ask("Region", "us-east-1")
        for key in ("ACCESS_KEY", "SECRET_KEY", "SESSION_TOKEN"):
            env["MP_CRM_S3_" + key] = ask(
                "S3 "
                + key.lower().replace("_", " ")
                + (" (optional)" if key == "SESSION_TOKEN" else ""),
                secret=True,
                valid=None if key == "SESSION_TOKEN" else bool,
            )
    return db, cache, storage


def account():
    email = ask(
        "Administrator email",
        valid=lambda x: len(x) <= 254
        and re.fullmatch(r"[^\s@]+@[^\s@]+\.[a-zA-Z]{2,63}", x),
    )
    password = ask(
        "Administrator password (14–1024 characters, Enter to generate)",
        secret=True,
        valid=lambda x: not x or 14 <= len(x) <= 1024,
    )
    if password:
        if ask("Confirm password", secret=True) != password:
            raise ValueError("Passwords differ.")
    else:
        password = secrets.token_urlsafe(24)
        say("Save the generated initial password now: " + password)
    return email, password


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
                f"To trust this local HTTPS site in your browser, import its public CA certificate: {public_ca}"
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
                        f"Cannot verify {origin}{path}. Check DNS, TLS, routing and crm.sh status."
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
            raise ValueError(
                "Another installation is using this Compose project."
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


def start(root, state, credentials=None):
    crm = ["bash", root / "deploy/crm.sh"]
    if state["phase"] == "initialize":
        if credentials:
            email, password = credentials
        elif "email" in state:
            email = state["email"]
            say(
                f"Resuming bootstrap for {email}. An already created administrator keeps the original password."
            )
            password = ask(
                "Original initial password",
                secret=True,
                valid=lambda x: 14 <= len(x) <= 1024,
            )
        else:
            email, password = account()
        run(crm + ["initialize", email], cwd=root, data=password + "\n")
        state.pop("email", None)
        state["phase"] = "verify"
        store_state(root, state)
    else:
        run(crm + ["start"], cwd=root)
    run(crm + ["check-services"])
    _, origin, cookie_name = installed_settings(root)
    ready(origin, caddy_trust(root, origin), cookie_name)
    state["phase"] = "ready"
    store_state(root, state)
    say(
        f"Ready at {origin}\nInstance directory: {root}\nRun bash deploy/crm.sh status from that directory. Use stop or start to control the instance."
    )
    if state["mode"] == "dev":
        say(
            "Edit app/client for live reload. Rebuild with bash deploy/crm.sh reload /new/backup/path."
        )


def choose_version(mode):
    if mode == "dev":
        return ask("Git branch", "develop"), None
    local = os.environ.get("MP_CRM_RELEASE_ASSETS") if mode == "prod" else None
    if local:
        evidence = json.loads((Path(local) / "release-artifact.json").read_text())
        from release import version_key

        version_key(evidence["version"])
        say("Trusted local release kit: " + evidence["version"])
        version = ask(
            "Type exact release version", valid=lambda x: x == evidence["version"]
        )
    elif mode == "source":
        version = ask("Release tag or explicit source branch", valid=bool)
    else:
        listing = release("list")
        if not listing:
            raise ValueError(
                "No installable releases. Rerun and choose source, or use install-dev.sh."
            )
        rows = [line.split() for line in listing.splitlines()]
        say("Available versions:\n" + listing)
        default = next(
            (r[0] for channel in ("stable", "beta") for r in rows if r[1] == channel),
            "",
        )
        version = ask(
            "Exact published version (enter previews explicitly)",
            default,
            valid=lambda x: any(r[0] == x for r in rows),
        )
    return version, local


def install(mode):
    # Compose gives shell variables priority over .env. Keep other checkouts'
    # configuration out of this installer and all of its child processes.
    for key in conflicting_environment():
        os.environ.pop(key)
    name = ask("Instance name", f"mp-crm-{mode}", valid=PROJECT.fullmatch)
    root = (
        Path(ask("Installation directory", str(Path.home() / name)))
        .expanduser()
        .absolute()
    )
    if root.is_symlink() or root.is_file():
        raise ValueError("Choose a directory, without a symlink at the destination.")
    parent = root.parent
    while not parent.exists():
        parent = parent.parent
    if not parent.is_dir() or not os.access(parent, os.W_OK | os.X_OK):
        raise ValueError(f"No permission to create the installation under {parent}.")
    if state_file(root).is_file():
        state = json.loads(state_file(root).read_text())
        if state["mode"] != mode:
            raise ValueError("This directory belongs to another installation mode.")
        say(
            f"Existing instance at {root}, phase {state['phase']}. Configuration and accounts are preserved."
        )
        if ask("Start/resume and check readiness?", "no", ("yes", "no")) == "yes":
            project, _, _ = installed_settings(root)
            with project_lock(project):
                start(root, state)
        return
    if root.exists() and any(root.iterdir()):
        raise ValueError(
            "Destination is occupied. Choose an empty directory or manage the existing instance with crm.sh."
        )
    project = ask("Compose project name", name, valid=PROJECT.fullmatch)
    host_check("host_check_project", project)
    version, assets = choose_version(mode)
    env = {
        "COMPOSE_PROJECT_NAME": project,
        "MP_CRM_ENV": "development" if mode == "dev" else "production",
        "MP_CRM_AUTH_COOKIE_NAME": "mp_crm_" + secrets.token_hex(8),
        "MP_CRM_CACHE_NAMESPACE": project[:46] + "-" + secrets.token_hex(8),
    }
    options = ["--development"] if mode == "dev" else []
    transport = network(env, options, mode)
    db, cache, storage = dependencies(env, options)
    credentials = account()
    origin = env["MP_CRM_AUTH_WEB_ORIGIN"]
    say(
        f"Directory: {root}\nProject: {project}\nMode: {mode}, revision: {version}\n"
        f"Listen: {env['WEB_HOST']}:{env['WEB_PORT']}, {transport}, origin: {origin}\n"
        f"PostgreSQL: {db}, Redis: {cache}, files: {storage}\nAdministrator: {credentials[0]}"
    )
    if db == "external":
        say(
            f"PostgreSQL target: {env['MP_CRM_DATABASE_HOST']}:{env['MP_CRM_DATABASE_PORT']}, "
            f"database {env['POSTGRES_DB']}, owner {env['POSTGRES_USER']}, TLS {env['MP_CRM_DATABASE_SSLMODE']}"
        )
    if cache == "external":
        redis = urlsplit(env["MP_CRM_CACHE_REDIS_URL"])
        say(f"Redis target: {redis.scheme}://{redis.hostname}:{redis.port or 6379}")
    if storage == "s3":
        say(
            f"S3 target: {env['MP_CRM_S3_ENDPOINT']}, bucket {env['MP_CRM_S3_BUCKET']}, "
            f"region {env['MP_CRM_S3_REGION']}"
        )
    if ask("Install and start?", "no", ("yes", "no")) != "yes":
        say("Cancelled.")
        return
    with project_lock(project):
        host_check("host_check_project", project)
        prepare(root, project, mode, version, assets, options, env, credentials)


def require_private(path):
    if path.stat().st_mode & 0o077:
        raise ValueError(
            f"{path} does not enforce private Unix permissions. Choose a Linux filesystem directory."
        )


def write_env(stage, env):
    path = stage / ".env"
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w") as out:
        require_private(path)
        out.writelines(env_line(key, value) for key, value in env.items())


def clone_source(stage, version):
    repository = os.environ.get("MP_CRM_SOURCE_REPOSITORY", REPO)
    parsed = urlsplit(repository)
    if parsed.scheme in ("http", "https") and (parsed.username or parsed.password or parsed.query):
        raise ValueError("Use a source URL without embedded credentials or query parameters.")
    while True:
        if version.startswith("-"):
            raise ValueError("Invalid source revision.")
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
                    version,
                    "--",
                    repository,
                    checkout,
                ],
                umask=0o022,
            )
            if (checkout / "deploy/install-main.sh").is_file():
                os.replace(checkout, stage)
                return run(["git", "rev-parse", "HEAD"], cwd=stage, capture=True)
        say(
            f"{version} predates interactive installation. Select a compatible branch or tag."
        )
        version = ask("Alternative Git ref (Enter to cancel)")
        if not version:
            raise ValueError("Cancelled before creating the instance.")
        if (
            ask(
                f"Install the reviewed configuration using {version}?",
                "no",
                ("yes", "no"),
            )
            != "yes"
        ):
            raise ValueError("Cancelled before creating the instance.")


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


def prepare(root, project, mode, version, assets, options, env, credentials):
    root.parent.mkdir(parents=True, exist_ok=True)
    state = {"phase": "initialize", "mode": mode, "email": credentials[0]}
    with tempfile.TemporaryDirectory(
        prefix=".mp-crm-install-", dir=root.parent
    ) as temp:
        stage = Path(temp) / "instance"
        stage.mkdir(mode=0o700)
        require_private(stage)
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
            revision = clone_source(stage, version)
            image = (
                f"{project}-development:local"
                if mode == "dev"
                else f"{project}-production:{revision}"
            )
            if mode == "source":
                product_version = json.loads((stage / "package.json").read_text())[
                    "version"
                ]
                tags = run(
                    ["git", "tag", "--points-at", "HEAD"], cwd=stage, capture=True
                )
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
        write_env(stage, env)
        (stage / ".crm-options").write_text(
            "".join(option + "\n" for option in options)
        )
        store_state(stage, state)
        os.rename(stage, root)
    start(root, state, credentials)


if __name__ == "__main__":
    try:
        with open("/dev/tty", "w", buffering=1) as TTY, open("/dev/tty") as ANSWERS:
            install(sys.argv[1])
    except (
        OSError,
        EOFError,
        ValueError,
        subprocess.CalledProcessError,
        KeyboardInterrupt,
    ) as error:
        print(f"Installation stopped. {error}", file=sys.stderr)
        sys.exit(1)
