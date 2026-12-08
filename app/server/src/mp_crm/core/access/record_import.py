"""Atomic spreadsheet import through the ordinary metadata and record boundaries."""

import hashlib
import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal, cast
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.import_values import (
    ImportCell,
    ImportColumn,
    ImportTable,
    array_cell,
    scalar_cell,
    source_datetime,
)
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.configuration.import_fields import ImportFields
from mp_crm.core.configuration.public_resources import PublicResources
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import current_context
from mp_crm.core.execution.i_command_replay_repository import ICommandReplayRepository
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.records.codec import decode
from mp_crm.records.errors import (
    LocalizedValidationError,
    RequiredFieldError,
    ValueValidationError,
    fail_conflict,
    fail_localized_value,
)
from mp_crm.records.models import FieldDefinition, ObjectDefinition
from mp_crm.relations.active_targets import active_targets

_DATES = frozenset({"createdAt", "updatedAt"})
_MAX_PREVIEW_ERRORS = 20
type MatchStatus = Literal["matched", "missing", "ambiguous"]


def _row_error(
    error: ValueValidationError, number: int, field: str | None = None
) -> LocalizedValidationError:
    if isinstance(error, RequiredFieldError):
        return LocalizedValidationError(
            "importErrorRequiredScalar",
            f"Строка {number}, поле {error.field}: {error}",
            row=number,
            field=error.field,
        )
    location = f"Строка {number}, поле {field}" if field else f"Строка {number}"
    if isinstance(error, LocalizedValidationError):
        if error.row is not None:
            return error
        return LocalizedValidationError(
            error.label_key,
            f"{location}: {error}",
            *error.values,
            row=number,
            field=field,
        )
    return LocalizedValidationError(
        "importErrorInvalidRow", f"{location}: {error}", row=number, field=field
    )


@dataclass(slots=True)
class _Prepared:
    values: dict[str, object] = field(default_factory=dict[str, object])
    dates: dict[str, datetime] = field(default_factory=dict[str, datetime])


@dataclass(slots=True)
class _Preparation:
    actor_id: UUID
    decision: RecordDecision
    table: ImportTable
    known: dict[str, FieldDefinition]
    new_fields: dict[str, tuple[str, str]]
    fallback_user: str | None = None
    related_titles: dict[str, dict[str, object]] | None = None
    matches: dict[tuple[str, str], tuple[MatchStatus, object]] = field(
        default_factory=dict[tuple[str, str], tuple[MatchStatus, object]]
    )
    match_counts: dict[MatchStatus, int] = field(
        default_factory=lambda: {"matched": 0, "missing": 0, "ambiguous": 0}
    )


class RecordImport:
    def __init__(  # noqa: PLR0913 - authorized commands, lookups and configuration.
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        queries: AuthorizedRecordQueries,
        commands: AuthorizedRecordCommands,
        fields: ImportFields,
        resources: PublicResources,
        replays: ICommandReplayRepository,
        accounts: IAccountRepository,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._queries = queries
        self._commands = commands
        self._fields = fields
        self._resources = resources
        self._replays = replays
        self._accounts = accounts

    async def apply(
        self,
        actor_id: UUID,
        object_key: str,
        table: ImportTable,
        key: str | None = None,
    ) -> int:
        table.validate()

        async def operation() -> int:
            decision = await self._authorization.resolve(actor_id, object_key)
            decision.require("create")
            decision.require("read")
            if key is None:
                return await self._insert(actor_id, decision, table)
            digest = self._digest(object_key, table)
            await self._replays.lock(actor_id, "record.import", key)
            replay = await self._replays.get(actor_id, "record.import", key)
            if replay is not None:
                if replay[0] != digest:
                    fail_conflict("Ключ повтора уже использован для другого импорта.")
                return cast("int", replay[1]["created"])
            count = await self._insert(actor_id, decision, table)
            await self._replays.save(
                actor_id, "record.import", key, digest, {"created": count}
            )
            return count

        return await self._uow.execute(operation)

    async def preview(
        self, actor_id: UUID, object_key: str, table: ImportTable
    ) -> dict[str, object]:
        table.validate()

        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor_id, object_key)
            decision.require("create")
            decision.require("read")
            require_model_revision(decision, table.model_revision)
            preparation = self._mapping(actor_id, decision, table)
            problems: list[dict[str, object]] = []
            prepared = await self._prepare(preparation, problems)
            await self._fields.ensure(
                actor_id,
                object_key,
                preparation.new_fields,
                table.title_locale,
                preview=True,
            )
            return {
                "rows": len(table.rows),
                "invalidRows": len(table.rows) - len(prepared),
                "matches": preparation.match_counts,
                "errors": problems,
                "newFields": sorted(preparation.new_fields),
            }

        return await self._uow.execute(operation, read=True)

    @staticmethod
    def _digest(object_key: str, table: ImportTable) -> str:
        # The sheet can exceed the size limit for ordinary record snapshots.
        payload = {
            "object": object_key,
            "revision": table.model_revision,
            "headers": table.headers,
            "rows": table.rows,
            "timeZone": table.time_zone,
            "titleLocale": table.title_locale,
            "execution": current_context().semantic_payload(),
            "mapping": [
                (item.column, item.field, item.new_field) for item in table.mapping
            ],
        }
        if table.user_fallback != "system":
            payload["userFallback"] = table.user_fallback
        if table.relation_fallbacks:
            payload["relationFallbacks"] = {
                key: (policy.mode, policy.field)
                for key, policy in table.relation_fallbacks.items()
            }
        encoded = json.dumps(
            payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
        )
        return hashlib.sha256(encoded.encode()).hexdigest()

    async def _prepare(
        self, preparation: _Preparation, problems: list[dict[str, object]] | None = None
    ) -> list[_Prepared]:
        table = preparation.table
        prepared: list[_Prepared] = []
        for number, row in enumerate(table.rows, 2):
            result = _Prepared()
            invalid = False
            for item in table.mapping:
                try:
                    await self._cell(preparation, result, item, row[item.column])
                except ValueValidationError as exc:
                    error = _row_error(exc, number, item.field)
                    if problems is None:
                        raise error from exc
                    self._report_problem(problems, error)
                    invalid = True
            if invalid:
                continue
            try:
                await self._validate_required(preparation, result, number)
                if problems is not None:
                    await self._commands.validate_import_create(
                        preparation.actor_id,
                        preparation.decision,
                        RecordCreate(
                            table.model_revision,
                            {
                                key: value
                                for key, value in result.values.items()
                                if key in preparation.known
                            },
                            time_zone=table.time_zone,
                            title_locale=table.title_locale,
                        ),
                    )
            except ValueValidationError as exc:
                if problems is None:
                    raise
                self._report_problem(
                    problems,
                    _row_error(exc, number),
                )
            else:
                prepared.append(result)
        return prepared

    @staticmethod
    def _report_problem(
        problems: list[dict[str, object]], error: LocalizedValidationError
    ) -> None:
        if len(problems) < _MAX_PREVIEW_ERRORS:
            problems.append(error.message_details())

    async def _insert(
        self, actor_id: UUID, decision: RecordDecision, table: ImportTable
    ) -> int:
        object_key = decision.definition.key
        require_model_revision(decision, table.model_revision)
        preparation = self._mapping(actor_id, decision, table)
        prepared = await self._prepare(preparation)
        if preparation.new_fields:
            await self._fields.ensure(
                actor_id, object_key, preparation.new_fields, table.title_locale
            )
            decision = await self._authorization.resolve(actor_id, object_key)
        for number, result in enumerate(prepared, 2):
            dates = result.dates
            try:
                await self._commands.create_imported(
                    actor_id,
                    object_key,
                    RecordCreate(
                        decision.model_revision,
                        result.values,
                        time_zone=table.time_zone,
                        title_locale=table.title_locale,
                    ),
                    (dates.get("createdAt"), dates.get("updatedAt")),
                )
            except ValueValidationError as exc:
                raise _row_error(exc, number) from exc
        return len(prepared)

    @staticmethod
    def _mapping(
        actor_id: UUID, decision: RecordDecision, table: ImportTable
    ) -> _Preparation:
        known = {item.key: item for item in decision.definition.fields}
        new_fields = {
            item.field: item.new_field
            for item in table.mapping
            if item.new_field is not None
        }
        if new_fields.keys() & (known.keys() | _DATES):
            fail_localized_value(
                "importErrorFieldTaken",
                "Ключ нового поля занят. Выберите существующее поле или измените ключ.",
            )
        if any(
            kind in {"relation", "relation_many"} for _, kind in new_fields.values()
        ):
            fail_localized_value(
                "importErrorExistingRelation",
                "Для импорта связи выберите существующее поле связи.",
            )
        for item in table.mapping:
            if item.field not in new_fields and item.field not in _DATES:
                decision.definition.field(item.field)
                decision.validate_values({item.field: None}, "create")
            if item.field in _DATES and not decision.field_readable(item.field):
                raise AccessDeniedError
        preparation = _Preparation(actor_id, decision, table, known, new_fields)
        RecordImport._validate_fallbacks(preparation)
        return preparation

    @staticmethod
    def _validate_fallbacks(plan: _Preparation) -> None:
        mapped = {item.field for item in plan.table.mapping if item.new_field is None}
        targets: set[str] = set()
        for key, policy in (plan.table.relation_fallbacks or {}).items():
            relation = plan.known.get(key)
            if (
                key not in mapped
                or relation is None
                or relation.always_required
                or relation.type not in {"relation", "relation_many"}
            ):
                fail_localized_value(
                    "importErrorOptionalPolicy",
                    "Fallback requires a mapped optional relation.",
                )
            polymorphic, objects = RecordImport._targets(plan.decision, key)
            if not polymorphic and len(objects) == 1 and objects[0].key == "User":
                fail_localized_value(
                    "importErrorUserPolicy",
                    "Choose the user substitution policy for this relation.",
                )
            if policy.mode == "text":
                fallback = policy.field or key + "String"
                if fallback in targets or fallback in mapped | plan.new_fields.keys():
                    fail_localized_value(
                        "importErrorSeparateText",
                        "Choose a separate fallback field for each relation.",
                    )
                target = plan.known.get(fallback)
                if (policy.field and target is None) or (
                    target is not None
                    and target.type not in {"short_text", "long_text"}
                ):
                    fail_localized_value(
                        "importErrorTextRequired",
                        "Fallback requires an existing text field.",
                    )
                if target is not None:
                    plan.decision.validate_values({fallback: None}, "create")
                targets.add(fallback)
            elif policy.field is not None:
                fail_localized_value(
                    "importErrorTextRequired",
                    "A fallback field requires the text policy.",
                )

    async def _cell(
        self,
        plan: _Preparation,
        result: _Prepared,
        item: ImportColumn,
        value: ImportCell,
    ) -> None:
        if value is None or value == "":
            return
        key = item.field
        if key in _DATES:
            result.dates[key] = source_datetime(value, plan.table.time_zone)
            return
        kind = item.new_field[1] if item.new_field else plan.known[key].type
        if kind not in {"relation", "relation_many"}:
            converted = scalar_cell(kind, value, plan.table.time_zone)
            if definition := plan.known.get(key):
                decode(definition, converted)
            result.values[key] = converted
            return
        await self._relation_cell(plan, result, item, value)

    async def _relation_cell(
        self,
        plan: _Preparation,
        result: _Prepared,
        item: ImportColumn,
        value: ImportCell,
    ) -> None:
        key = item.field
        many = plan.known[key].type == "relation_many"
        labels = array_cell(value) if many else [value]
        polymorphic, targets = self._targets(plan.decision, key)
        user_relation = (
            not polymorphic and len(targets) == 1 and targets[0].key == "User"
        )
        missing = False
        references: list[object] = []
        for label in labels:
            if not isinstance(label, (str, int, float, bool)):
                fail_localized_value(
                    "importErrorRelationName", "Для связи укажите название записи."
                )
            lookup = (key, str(label))
            if lookup not in plan.matches:
                plan.matches[lookup] = await self._reference(
                    plan.actor_id, plan.decision, plan.known[key], lookup[1]
                )
            status, found = plan.matches[lookup]
            plan.match_counts[status] += 1
            if found is None and user_relation:
                found = await self._user_fallback(plan)
            if found is None:
                missing = True
            elif not user_relation or found not in references:
                references.append(found)
        if missing:
            await self._fallback(plan, result, key, str(value))
        if references:
            result.values[key] = references if many else references[0]

    async def _user_fallback(self, plan: _Preparation) -> str:
        if plan.table.user_fallback == "currentUser":
            return str(plan.actor_id)
        if plan.table.user_fallback == "system":
            return str(SYSTEM_USER_ID)
        if plan.fallback_user is None:
            administrators = await self._accounts.get_administrators()
            active = [
                user for user in administrators if user.values.get("blockedAt") is None
            ]
            if not active:
                fail_localized_value(
                    "importErrorNoAdministrator",
                    "Отсутствует активный администратор для подстановки.",
                )
            plan.fallback_user = str(
                min(active, key=lambda user: (user.created_at, user.id)).id
            )
        return plan.fallback_user

    async def _fallback(
        self, plan: _Preparation, row: _Prepared, key: str, original: str
    ) -> None:
        if plan.known[key].always_required:
            await self._require_related(plan, key)
        policy = (plan.table.relation_fallbacks or {}).get(key)
        if policy is not None and policy.mode == "skip":
            return
        if policy is not None and policy.mode == "reject":
            fail_localized_value(
                "importErrorUnmatched",
                "The relation has an unmatched or ambiguous value.",
            )
        fallback = (
            policy.field if policy is not None and policy.field else key + "String"
        )
        if any(column.field == fallback for column in plan.table.mapping):
            fail_localized_value(
                "importErrorSeparateText",
                "Fallback would overwrite another mapped field.",
            )
        if fallback not in plan.known:
            plan.new_fields[fallback] = (key + "_string", "long_text")
        elif plan.known[fallback].type not in {"short_text", "long_text"}:
            fail_localized_value(
                "importErrorTextRequired", "Fallback requires an existing text field."
            )
        else:
            plan.decision.validate_values({fallback: None}, "create")
            decode(plan.known[fallback], original)
        if fallback in row.values:
            fail_localized_value(
                "importErrorSeparateText",
                "Multiple relations resolved to the same fallback field.",
            )
        row.values[fallback] = original

    async def _validate_required(
        self, plan: _Preparation, row: _Prepared, number: int
    ) -> None:
        decision = plan.decision
        dates = row.dates
        if (
            "createdAt" in dates
            and "updatedAt" in dates
            and dates["createdAt"] > dates["updatedAt"]
        ):
            key = "importErrorDateOrder"
            diagnostic = "The update date precedes the creation date."
            raise LocalizedValidationError(
                key,
                diagnostic,
                row=number,
            )
        for item in decision.definition.fields:
            if (
                item.always_required
                and item.type in {"relation", "relation_many"}
                and not item.archived
                and item.key != decision.definition.owner_field
                and not row.values.get(item.key)
            ):
                await self._require_related(plan, item.key, number)

    async def _require_related(
        self, plan: _Preparation, key: str, number: int | None = None
    ) -> None:
        _, targets = self._targets(plan.decision, key)
        if plan.related_titles is None:
            translations = await self._resources.translations(
                plan.actor_id, plan.table.title_locale
            )
            plan.related_titles = cast(
                "dict[str, dict[str, object]]", translations["entities"]
            )
        names = ", ".join(
            str(plan.related_titles.get(target.key, {}).get("plural") or target.key)
            for target in targets
        )
        prefix = f"Строка {number}, поле {key}: " if number is not None else ""
        label = "importErrorRequiredRelation"
        diagnostic = (
            f"{prefix}Обязательная связь не найдена однозначно. "
            f"Проверьте название и доступ. Сначала импортируйте записи "
            f"связанного объекта «{names}», затем повторите импорт."
        )
        raise LocalizedValidationError(
            label,
            diagnostic,
            names,
            row=number,
            field=key if number is not None else None,
        )

    @staticmethod
    def _targets(
        decision: RecordDecision, field: str
    ) -> tuple[bool, tuple[ObjectDefinition, ...]]:
        if decision.graph is None:
            raise AccessDeniedError
        relation = decision.graph.endpoint(decision.definition.key, field)
        forward = (
            relation.source.key == decision.definition.key
            and relation.spec.source_field == field
        )
        return (
            forward and relation.spec.polymorphic,
            active_targets(relation) if forward else (relation.source,),
        )

    async def _reference(
        self,
        actor_id: UUID,
        decision: RecordDecision,
        item: FieldDefinition,
        label: str,
    ) -> tuple[MatchStatus, object]:
        polymorphic, targets = self._targets(decision, item.key)
        found: object | None = None
        for target in targets:
            try:
                access = await self._authorization.resolve(
                    actor_id, target.key, reference=True
                )
            except AccessDeniedError:
                continue
            if not access.allows("read") or not access.field_readable(
                target.title_field
            ):
                continue
            page = await self._queries.page(
                actor_id,
                target.key,
                RecordQuery(
                    limit=2,
                    filters=[
                        {
                            "field": target.title_field,
                            "op": "eq",
                            "value": label,
                        }
                    ],
                ),
                fields=(target.title_field,),
                reference=True,
            )
            if page.total > 1 or (page.items and found is not None):
                return "ambiguous", None
            if page.items:
                record_id = str(page.items[0].id)
                found = (
                    {"objectKey": target.key, "recordId": record_id}
                    if polymorphic
                    else record_id
                )
        return ("missing", None) if found is None else ("matched", found)
