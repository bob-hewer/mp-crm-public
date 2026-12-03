"""Restricted Web Push destinations and RFC 8292 headers for payloadless wakeups."""

import re
from base64 import urlsafe_b64encode
from urllib.parse import urlsplit

from cryptography.hazmat.primitives import serialization
from py_vapid import Vapid02

# Push URLs are browser-supplied capabilities. Limit outbound traffic to the
# browser vendors' documented HTTPS push origins; never follow redirects.
MAX_ENDPOINT_LENGTH = 2048
_SERVICE = re.compile(
    r"(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)?push\.apple\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)"
)


def push_origin(endpoint: str) -> str:
    parsed = urlsplit(endpoint)
    if (
        len(endpoint) > MAX_ENDPOINT_LENGTH
        or not endpoint.isascii()
        or not endpoint.isprintable()
        or " " in endpoint
        or "\\" in endpoint
        or parsed.scheme != "https"
        or not _SERVICE.fullmatch(parsed.netloc)
        or parsed.path in {"", "/"}
        or parsed.fragment
    ):
        message = "Unsupported browser push endpoint"
        raise ValueError(message)
    return f"https://{parsed.netloc}"


def public_key(pem: bytes) -> str:
    public = Vapid02.from_pem(pem).public_key.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    return urlsafe_b64encode(public).rstrip(b"=").decode("ascii")


def push_headers(pem: bytes, origin: str, subject: str) -> dict[str, str]:
    signer = Vapid02.from_pem(pem)
    # Settings already validates the HTTPS application origin. The library
    # otherwise rejects valid URI contacts with ports and IPv6 addresses.
    signer.conf["no-strict"] = True
    return {
        **signer.sign({"aud": origin, "sub": subject}),
        "TTL": "600",
    }
