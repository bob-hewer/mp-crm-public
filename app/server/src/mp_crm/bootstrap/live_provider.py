"""Live invalidation dependencies composed at application scope."""

from dishka import Provider, Scope

from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.presentation.live_updates import LiveUpdateHub
from mp_crm.orm.field_editing import FieldEditingRepository
from mp_crm.records.field_editing import IFieldEditingRepository, RecordEditGate


def create_live_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(LiveUpdateHub)
    provider.provide(FieldEditingRepository, provides=IFieldEditingRepository)
    provider.provide(RecordEditGate)
    provider.provide(FieldEditing)
    return provider
