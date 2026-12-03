# Authorization

Users obtain grants through role bindings, including group membership. The [effective ACL](../../app/server/src/mp_crm/core/access/effective_acl.py) resolves policy inputs into object actions, field grants and row scopes. The [compiled access plan](../../app/server/src/mp_crm/core/access/access_plan.py) combines object metadata with that decision. An unrestricted scope admits all applicable rows. Owner and group scopes use the object's configured ownership relations.

Record reads and queries apply visibility before counts, pagination and field projection. Writes authorize the action, target and affected fields. Relation, calculated value and filter dependencies have their own visibility checks. Administrative actions and automation invocation use their specific authorization boundaries. UI affordances reflect the projected permissions.

Extend existing access services when adding a route so the query scope, mutation checks and public response stay consistent. [Access scope tests](../../app/server/tests/test_access_scope_contracts.py) and [query proof tests](../../app/server/tests/test_acl_query_proof.py) cover these contracts.
