package postgres

import (
	"slices"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func (t *recordTx) proposedLinks(g *records.Graph, ref records.Ref, fresh bool, field string) ([]records.Ref, error) {
	var stored []records.Ref
	if !fresh {
		var err error
		stored, err = t.members(ref, field)
		if err != nil {
			return nil, err
		}
	}
	return g.LinksFrom(ref, field, stored)
}

// Resolve authorization against the proposed graph before exposing validation
// results. New records have no stored owner; createdBy is supplied by the
// repository on insertion. Existing records may change ownership from either
// endpoint. No client-supplied baseline or display name is trusted.
func (t *recordTx) proposedScopes(g *records.Graph, ref records.Ref, fresh bool, d metadata.RecordAccess, needed metadata.RowScopes) (metadata.RowScopes, error) {
	mask := metadata.ScopeAll
	if d.Admin {
		return mask, nil
	}
	if needed&metadata.ScopePersonalList != 0 && ref.Object == "TaskList" {
		node, ok := g.Lookup(ref)
		private := false
		if !fresh {
			stmt := "SELECT o." + attr("private") + " IS TRUE AND " + t.taskListOwner("o") + "=$2::uuid FROM " + objectTable(ref.Object) + " o WHERE o.id=$1"
			if err := t.QueryRow(t.ctx, stmt, ref.ID, t.actor.SubjectID).Scan(&private); err != nil {
				return 0, err
			}
		}
		if ok && node.IsAssigned("private") {
			private = (fresh || private) && node.Assignments()["private"] == true
		}
		if private {
			mask |= metadata.ScopePersonalList
		}
	}
	if needed&metadata.ScopeOwn != 0 {
		own := fresh // The repository stamps every inserted node with the authenticated actor.
		if !fresh {
			var err error
			own, err = t.proposedOwner(g, ref, d.AssigneeField())
			if err != nil {
				return 0, err
			}
		}
		if own {
			mask |= metadata.ScopeOwn
		}
	}
	if needed&metadata.ScopeGroup != 0 && len(d.Groups) > 0 && d.GroupField != "" {
		members, err := t.proposedLinks(g, ref, fresh, d.GroupField)
		if err != nil {
			return 0, err
		}
		for _, member := range members {
			if member.Object == "Group" && slices.Contains(d.Groups, member.ID) {
				mask |= metadata.ScopeGroup
				break
			}
		}
	}
	return mask, nil
}

// Read the immutable creator and the original assignee together. Only the
// assignee can change through the graph, including from its inverse endpoint.
func (t *recordTx) proposedOwner(g *records.Graph, ref records.Ref, field string) (bool, error) {
	assigneeColumn := "NULL::text"
	if field != "" {
		assigneeColumn = attr(field+"Id") + "::text"
	}
	var creator bool
	var assignee *string
	query := "SELECT " + attr("createdById") + "=$2::uuid," + assigneeColumn + " FROM " + objectTable(ref.Object) + " WHERE id=$1"
	if err := t.QueryRow(t.ctx, query, ref.ID, t.actor.SubjectID).Scan(&creator, &assignee); err != nil {
		return false, err
	}
	if creator || field == "" {
		return creator, nil
	}
	var stored []records.Ref
	if assignee != nil {
		stored = []records.Ref{{Object: "User", ID: *assignee}}
	}
	proposed, err := g.LinksFrom(ref, field, stored)
	return slices.Contains(proposed, records.Ref{Object: "User", ID: t.actor.SubjectID}), err
}

// Check both sides of an ownership change before validation or SQL uniqueness
// errors can reveal information about a value outside the caller's authority.
// authorizeResult repeats the final check against the actual persisted edges.
func (t *recordTx) checkGraphFields(g *records.Graph, r *records.Record, fields []string) error {
	ref := r.Ref()
	action := "create"
	if !r.IsDraft() {
		action = "update"
		if err := t.checkAccess(ref, action, fields); err != nil {
			return err
		}
	}
	d := t.decisions[ref.Object]
	mask, err := t.proposedScopes(g, ref, r.IsDraft(), d, fieldScopes(ref.Object, d, action))
	if err != nil {
		return err
	}
	if !d.Permits(action, mask, "") {
		return records.ErrNotFound
	}
	return t.checkFields(ref.Object, d, action, mask, fields)
}
