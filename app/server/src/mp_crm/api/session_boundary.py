"""Transport-only bridge from a verified session to the application actor ID."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TypeVar
from uuid import UUID

from fastapi import Request

from mp_crm.api.auth_policy import AuthHttpPolicy
from mp_crm.core.auth.api_access import ApiAccess
from mp_crm.core.auth.errors import ApiAuthenticationRequiredError
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.execution.context import mutation_context
from mp_crm.core.identity.errors import IdentityValidationError
from mp_crm.records.operation_scope import record_operation, record_target
from mp_crm.relations.models import RecordReference

T = TypeVar("T")


@dataclass(frozen=True)
class SessionHttpBoundary:
    sessions: SessionAccess
    policy: AuthHttpPolicy
    api: ApiAccess

    async def execute(  # noqa: PLR0913 - transport actor, mode and trusted record intent.
        self,
        request: Request,
        operation: Callable[[UUID], Awaitable[T]],
        *,
        mutation: bool = False,
        read: bool | None = None,
        record_objects: frozenset[str] | None = None,
        target: RecordReference | None = None,
        scalar_fields: frozenset[str] | None = None,
    ) -> T:
        async def apply(actor: UUID) -> T:
            with mutation_context(
                ignore_n8n_trigger=_boolean_header(request, "x-mp-ignore-n8n-trigger"),
                ignore_workflows=_boolean_header(request, "x-mp-ignore-workflows"),
            ):
                return await operation(actor)

        with (
            record_operation(record_objects),
            record_target(target, fields=scalar_fields),
        ):
            authorization = request.headers.get("authorization")
            if authorization is not None:
                scheme, separator, token = authorization.partition(" ")
                if (
                    scheme.lower() != "bearer"
                    or not separator
                    or not token
                    or " " in token
                ):
                    raise ApiAuthenticationRequiredError
                return await self.api.execute_actor(
                    token,
                    apply,
                    read=not mutation if read is None else read,
                )
            self.policy.require_origin(request, mutation=mutation)
            return await self.sessions.execute_actor(
                self.policy.token(request),
                apply,
                csrf_token=self.policy.csrf(request),
                mutation=mutation,
                read=not mutation if read is None else read,
            )


def _boolean_header(request: Request, name: str) -> bool:
    value = request.headers.get(name)
    if value not in {None, "true", "false"}:
        message = f"{name} must be true or false"
        raise IdentityValidationError(message)
    return value == "true"
