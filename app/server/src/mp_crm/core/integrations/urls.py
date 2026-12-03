"""Reject ambiguous URLs and private literal addresses before storing an endpoint."""

from ipaddress import ip_address
from urllib.parse import urlsplit

FIRST_PRINTABLE_CHARACTER = 33


def validate_webhook_url(value: str) -> str:
    message = "Webhook URL must be a public HTTPS URL without credentials or fragment"
    try:
        parsed = urlsplit(value)
        host = parsed.hostname
        port = parsed.port
    except ValueError:
        raise ValueError(message) from None
    invalid = (
        value != value.strip()
        or not value.isascii()
        or any(ord(character) < FIRST_PRINTABLE_CHARACTER for character in value)
        or "\\" in value
        or parsed.scheme != "https"
        or not host
        or parsed.username is not None
        or parsed.password is not None
        or parsed.fragment
        or port == 0
    )
    if invalid or host is None:
        raise ValueError(message)
    try:
        address = ip_address(host)
    except ValueError:
        if host.lower() == "localhost" or host.lower().endswith(
            (".localhost", ".local")
        ):
            raise ValueError(message) from None
    else:
        if not address.is_global:
            raise ValueError(message)
    return value
