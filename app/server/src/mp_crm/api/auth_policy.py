"""Browser origin checks and session cookies; no persistence or business rules."""

from dataclasses import dataclass
from datetime import UTC, datetime
from urllib.parse import urlsplit

from fastapi import Response
from starlette.requests import HTTPConnection

from mp_crm.core.auth.errors import CsrfRejectedError
from mp_crm.core.auth.models import SessionGrant
from mp_crm.core.auth.origin import normalized_origin


@dataclass(frozen=True, slots=True)
class AuthHttpPolicy:
    origin: str
    cookie_name: str
    secure_cookie: bool
    origin_aliases: tuple[str, ...] = ()

    def token(self, connection: HTTPConnection) -> str | None:
        return connection.cookies.get(self.cookie_name)

    def csrf(self, connection: HTTPConnection) -> str | None:
        return connection.headers.get("x-csrf-token")

    def require_origin(
        self, connection: HTTPConnection, *, mutation: bool = True
    ) -> None:
        if connection.headers.get("sec-fetch-site") == "cross-site":
            raise CsrfRejectedError
        source = connection.headers.get("origin")
        if source is None and mutation:
            referer = connection.headers.get("referer")
            if referer:
                try:
                    parsed = urlsplit(referer)
                    if parsed.username is not None or parsed.password is not None:
                        raise CsrfRejectedError
                    source = f"{parsed.scheme}://{parsed.netloc}"
                except ValueError:
                    raise CsrfRejectedError from None
        if source is None:
            if mutation:
                raise CsrfRejectedError
            return
        try:
            actual = normalized_origin(source)
        except ValueError:
            raise CsrfRejectedError from None
        if actual != self.origin and actual not in self.origin_aliases:
            raise CsrfRejectedError

    def set_cookie(self, response: Response, grant: SessionGrant) -> None:
        deadline = grant.context.session.absolute_expires_at.astimezone(UTC)
        response.set_cookie(
            self.cookie_name,
            grant.token,
            path="/api",
            httponly=True,
            secure=self.secure_cookie,
            samesite="lax",
            expires=deadline if grant.context.session.remember_me else None,
            max_age=(
                max(0, int((deadline - datetime.now(UTC)).total_seconds()))
                if grant.context.session.remember_me
                else None
            ),
        )

    def clear_cookie(self, response: Response) -> None:
        response.set_cookie(
            self.cookie_name,
            "",
            max_age=0,
            expires=0,
            path="/api",
            httponly=True,
            secure=self.secure_cookie,
            samesite="lax",
        )
