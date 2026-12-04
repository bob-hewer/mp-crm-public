"""Read and update editable workflow documents without publishing versions."""

from typing import cast
from uuid import UUID

from psycopg.errors import UndefinedTable
from sqlalchemy import select
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.execution.json_codec import canonical_json, json_object
from mp_crm.core.workflows.definition_codec import decode_definition, encode_definition
from mp_crm.core.workflows.i_repository import IWorkflowRepository
from mp_crm.orm.execution.observer import action_change
from mp_crm.orm.workflows.tables import actions, workflows
from mp_crm.records.errors import DefinitionError


async def workflow_resources(session: AsyncSession) -> dict[str, object]:
    try:
        drafts = await session.execute(
            select(workflows.c.id, workflows.c.name, workflows.c.draft_json).order_by(
                workflows.c.id
            )
        )
        definitions = await session.execute(
            select(actions.c.id, actions.c.definition_json).order_by(actions.c.id)
        )
    except ProgrammingError as error:
        if not isinstance(error.orig, UndefinedTable):
            raise
        message = "Partial workflow storage; explicit repair is required"
        raise DefinitionError(message) from error
    return {
        "workflows": [
            {"id": str(key), "name": name, "draft": decode_definition(raw)}
            for key, name, raw in drafts
        ],
        "workflowActions": [
            {"id": str(key), "definition": json_object(raw)} for key, raw in definitions
        ],
    }


def changed_documents(
    before: dict[str, object], after: dict[str, object], section: str
) -> list[dict[str, object]]:
    previous = {
        str(item["id"]): item
        for item in cast("list[dict[str, object]]", before.get(section, []))
    }
    desired = {
        str(item["id"]): item
        for item in cast("list[dict[str, object]]", after.get(section, []))
    }
    if previous.keys() - desired.keys():
        msg = "Cannot remove an authored workflow or action via file publication"
        raise ConfigurationInvalidError(msg)
    return [item for key, item in desired.items() if item != previous.get(key)]


async def apply_workflow_resources(
    session: AsyncSession,
    repository: IWorkflowRepository,
    before: dict[str, object],
    after: dict[str, object],
) -> None:
    for section, table in (("workflows", workflows), ("workflowActions", actions)):
        for item in changed_documents(before, after, section):
            key = UUID(str(item["id"]))
            revision = (
                await session.scalar(select(table.c.revision).where(table.c.id == key))
                or 0
            )
            if section == "workflows":
                saved = await repository.save(
                    key,
                    revision,
                    str(item["name"]),
                    encode_definition(item["draft"]),
                )
            else:
                saved = await repository.save_action(
                    key,
                    revision,
                    canonical_json(cast("dict[str, object]", item["definition"])),
                )
            action_change(
                session,
                "workflow.draft_saved"
                if section == "workflows"
                else "workflow.action_saved",
                "Workflow" if section == "workflows" else "WorkflowAction",
                key,
                {"revision": saved["revision"]},
            )
