"""Pipeline collaborators are composed once, never constructed inside commands."""

from dishka import Provider, Scope

from mp_crm.core.access.crm_task_root_commands import CrmTaskRootCommands
from mp_crm.core.access.crm_task_roots import CrmTaskRoots
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.core.access.task_board_transitions import TaskBoardTransitions
from mp_crm.orm.crm_task_roots import CrmTaskRootRepository
from mp_crm.orm.task_boards import TaskBoardRepository
from mp_crm.pipelines.administration import PipelineAdministration
from mp_crm.pipelines.runtime import PipelineRuntime
from mp_crm.pipelines.store import PipelineStore
from mp_crm.workers.crm_task_root_backfill import CrmTaskRootBackfill


def create_pipeline_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(CrmTaskRootRepository)
    provider.provide(CrmTaskRoots)
    provider.provide(CrmTaskRootBackfill)
    provider.provide(CrmTaskRootCommands)
    provider.provide(PipelineStore)
    provider.provide(PipelineRuntime)
    provider.provide(PipelineAdministration)
    provider.provide(TaskBoardRepository)
    provider.provide(TaskBoardSettings)
    provider.provide(TaskBoardTransitions)
    return provider
