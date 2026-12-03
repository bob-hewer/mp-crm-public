"""Strict HTTP origin parsing shared by configuration and transport security."""

from urllib.parse import urlsplit


def normalized_origin(value: str) -> str:
    try:
        parsed = urlsplit(value)
        port = parsed.port
        host = parsed.hostname
    except ValueError:
        message = "Origin must contain a valid HTTP(S) host and port"
        raise ValueError(message) from None
    if (
        value != value.strip()
        or any(character.isspace() for character in value)
        or parsed.scheme not in {"http", "https"}
        or not host
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
        or "*" in value
        or "\\" in value
        or "%" in host
    ):
        message = (
            "Origin must be one explicit HTTP(S) origin without credentials or path"
        )
        raise ValueError(message)
    if ":" in host:
        host = f"[{host}]"
    default_port = 443 if parsed.scheme == "https" else 80
    suffix = f":{port}" if port is not None and port != default_port else ""
    return f"{parsed.scheme}://{host}{suffix}"
