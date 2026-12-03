"""Module grants come from roles, independently of object CRUD grants."""

from mp_crm.core.access.administration import permits
from mp_crm.core.access.models import Permission, PolicyState


def test_crm_includes_tasks_but_tasks_do_not_open_crm() -> None:
    crm = PolicyState(1, (Permission("$admin.crm", "read", "all"),))
    tasks = PolicyState(2, (Permission("$admin.tasks", "read", "all"),))
    assert permits(crm, "crm", "read")
    assert permits(crm, "tasks", "read")
    assert permits(tasks, "tasks", "read")
    assert not permits(tasks, "crm", "read")
    assert not permits(tasks, "settings", "read")
