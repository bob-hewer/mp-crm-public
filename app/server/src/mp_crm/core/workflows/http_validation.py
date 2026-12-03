"""Pure HTTP request preparation; shared by rehearsal and the actual transport."""

import json
import re
from typing import NoReturn

import httpx

from mp_crm.core.auth.origin import normalized_origin
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.workflows.http_models import MAX_HTTP_BYTES, HttpStep

FORBIDDEN_HEADERS = frozenset(
    {
        "host",
        "cookie",
        "authorization",
        "proxy-authorization",
        "content-length",
        "transfer-encoding",
        "connection",
        "idempotency-key",
    }
)
_HEADER_NAME = re.compile(r"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")


def invalid_http(message: str) -> NoReturn:
    raise ExecutionValidationError(message)


def _headers(step: HttpStep, key: str) -> dict[str, str]:
    if any(name.lower() in FORBIDDEN_HEADERS for name in step.headers):
        invalid_http("HTTP headers contain a forbidden header")
    if any(
        not _HEADER_NAME.fullmatch(name)
        or any((char < " " and char != "\t") or char == "\x7f" for char in value)
        for name, value in step.headers.items()
    ):
        invalid_http("HTTP header name or value contains invalid characters")
    if len({name.lower() for name in step.headers}) != len(step.headers):
        invalid_http("HTTP headers repeat a name")
    headers = {**step.headers, "Idempotency-Key": key}
    try:
        httpx.Headers(headers)
    except UnicodeEncodeError:
        invalid_http("HTTP headers must contain ASCII text")
    return headers


def prepare_http_request(
    step: HttpStep, origins: frozenset[str], key: str
) -> tuple[httpx.URL, dict[str, str], bytes | None]:
    try:
        url = httpx.URL(step.url)
    except httpx.InvalidURL:
        invalid_http("HTTP URL is invalid")
    if url.username or url.password or url.fragment or not url.host:
        invalid_http(
            "HTTP URL must have a host and must not contain credentials or a fragment"
        )
    try:
        origin = normalized_origin(
            str(url.copy_with(path="/", query=None, fragment=None))
        )
    except ValueError as error:
        invalid_http(str(error))
    if origin not in origins:
        invalid_http(
            "HTTP destination origin is not allowed by the server configuration"
        )
    headers = _headers(step, key)
    body = None
    if step.body is not None:
        canonical_json({"body": step.body})
        body = json.dumps(step.body, ensure_ascii=False, allow_nan=False).encode()
        if len(body) > MAX_HTTP_BYTES:
            invalid_http("HTTP request body is too large")
        headers = {
            name: value
            for name, value in headers.items()
            if name.lower() != "content-type"
        }
        headers["Content-Type"] = "application/json"
    return url, headers, body
