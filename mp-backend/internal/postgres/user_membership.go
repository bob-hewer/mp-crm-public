package postgres

import (
	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// User is read-only. A card delta on its two factory inverse fields is a
// batch of physical Role.users or Group.users edits. The User version guards
// the observed selection, and the graph still checks every physical owner.
func (plan *recordGraph) userMembershipGraph(version int64, edits []records.MembershipEdit) (*records.Graph, error) {
	t, user, field := plan.t, plan.root, edits[0].Field
	if err := lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden); err != nil {
		return nil, err
	}
	object := records.UserMembershipOwner(field)
	b, ok := t.cat.RelationBinding("User", field)
	if user.ID == iam.SystemUserID || object == "" || !ok || !b.Reversed || b.OwnerObject != object || b.OwnerField != "users" ||
		!records.ReadableField(t.cat, t.actor, "User", field) {
		return nil, records.ErrForbidden
	}
	if len(edits) > records.MaxRequestRecords {
		return nil, records.ErrInvalid
	}
	if err := t.checkAccess(user, "read", []string{field}); err != nil {
		return nil, err
	}
	var current int64
	if err := t.QueryRow(t.ctx, `SELECT coalesce(l.version,1) FROM `+accountUsers+` u
	 LEFT JOIN `+lifecycle+` l ON l.id=u.id WHERE u.id=$1 AND l.deleted_at IS NULL`, user.ID).Scan(&current); err != nil {
		return nil, err
	}
	if current != version {
		return nil, records.ErrVersionConflict
	}
	add := map[string]bool{}
	for _, edit := range edits {
		_, duplicate := add[edit.Target.ID]
		if duplicate || edit.Anchor != user || edit.Field != field || edit.Target.Object != object || !records.ValidID(edit.Target.ID) {
			return nil, records.ErrInvalid
		}
		add[edit.Target.ID] = edit.Add
	}
	ids := sortedKeys(add)
	if err := t.checkReadableTargets(object, ids); err != nil {
		return nil, err
	}
	rows, err := t.Query(t.ctx, "SELECT id::text,version FROM "+lifecycle+" WHERE id=ANY($1::text[]::uuid[]) ORDER BY id", ids)
	if err != nil {
		return nil, err
	}
	owners, err := pgx.CollectRows(rows, pgx.RowToStructByPos[records.VersionedID])
	if err != nil {
		return nil, err
	}
	if len(owners) != len(ids) {
		return nil, records.ErrNotFound
	}
	var graph *records.Graph
	for i, owner := range owners {
		row := records.Row{ID: owner.ID, Version: owner.Version}
		if i == 0 {
			graph, err = records.NewGraphWithRoots(t.cat, object, row, len(owners))
		} else {
			_, err = graph.Track(object, row)
		}
		if err != nil {
			return nil, err
		}
		if err := graph.EditMembership(records.Ref{Object: object, ID: owner.ID}, "users", user, add[owner.ID]); err != nil {
			return nil, err
		}
	}
	plan.root, plan.batchRoots = graph.Root().Ref(), ids
	return graph, nil
}
