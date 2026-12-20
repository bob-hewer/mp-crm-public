package postgres

import (
	"context"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// A module and its object grant may come from different roles. Compare them
// independently, then check the combined policy for each affected assignee.
// In particular, changes to booking rights never modify task assignments.
func narrowedTaskRoles(previous, next *metadata.Catalog) []string {
	roles := map[string]bool{}
	for _, id := range previous.ResourceRoleIDs() {
		member := access.Membership{Roles: map[string]bool{id: true}}
		for _, module := range []string{"tasks", "crm"} {
			if previous.AllowsResource("admin", module, "read", member) && !next.AllowsResource("admin", module, "read", member) {
				roles[id] = true
			}
		}
	}
	for object := range previous.RecordObjects() {
		if object != "Task" && !eligibleTaskContext(previous, object) {
			continue
		}
		policy, _ := previous.ObjectACL(object)
		before, _ := previous.RecordACL(object, nil)
		for _, grant := range policy.Grants {
			if grant.Action != "read" || roles[grant.RoleID] {
				continue
			}
			after, _ := next.RecordACL(object, map[string]bool{grant.RoleID: true})
			if !next.ObjectUse(object).Visible || object != "Task" && !eligibleTaskContext(next, object) ||
				before.AssigneeField() != after.AssigneeField() || before.GroupField != after.GroupField ||
				!slices.ContainsFunc(after.Grants, func(g metadata.RoleGrant) bool { return g.Action == "read" && g.Scope == grant.Scope }) {
				roles[grant.RoleID] = true
			}
		}
	}
	return sortedKeys(roles)
}

var taskAssignmentMembersSQL = `SELECT target_id FROM ` + edgeTable("Role", "users") + ` WHERE source_id=ANY($1::text[]::uuid[])
	UNION SELECT target_id FROM ` + edgeTable("Group", "users") + `
	WHERE source_id=ANY($2::text[]::uuid[]) OR source_id IN (
		SELECT source_id FROM ` + edgeTable("Group", "roles") + ` WHERE target_id=ANY($1::text[]::uuid[]))`

// Publication holds the exclusive record fence. Evaluate the candidate catalog
// in that transaction, before activating it for any reader. Do not walk the
// user directory or include archive imports awaiting historical memberships.
func (s *Service) reconcileTaskAccess(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, previous string) error {
	if _, ok := c.RelationBinding("Task", "assignee"); !ok {
		return nil
	}
	var args []any
	query := "SELECT DISTINCT o." + attr("assigneeId") + "::text FROM " + objectTable("Task") + " o WHERE " +
		activeKeyPredicate("Task", "o") + "o." + attr("assigneeId") + " IS NOT NULL"
	if prior := s.recordModel.Load(); prior != nil && prior.cat.Digest() == previous {
		roles := narrowedTaskRoles(prior.cat, c)
		if len(roles) == 0 {
			return nil
		}
		query += " AND o." + attr("assigneeId") + " IN (" + taskAssignmentMembersSQL + ")"
		args = append(args, roles, nil)
	}
	rows, err := tx.Query(ctx, query+" ORDER BY 1", args...)
	if err != nil {
		return err
	}
	subjects, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil || len(subjects) == 0 {
		return err
	}
	t := newRecordTx(ctx, tx, newRecordModel(c), iam.Principal{SubjectID: iam.SystemUserID}, records.GraphRules{})
	if err := t.releaseInaccessibleAssignments(subjects); err != nil {
		return err
	}
	return t.flushHistory()
}

func (t *recordTx) releaseInaccessibleAssignments(subjects []string) error {
	var ids []string
	for _, subject := range subjects {
		lost, err := t.inaccessibleTaskAssignments(subject, nil)
		if err != nil {
			return err
		}
		for _, id := range lost {
			if change := t.history[id]; change != nil && change.affects("assignee", "parentTask", "list") {
				// An explicit invalid assignment or move must still fail validation.
				continue
			}
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	// This is an invariant of access revocation. No task edit grant is
	// required of the role editor, who may have no access to private lists.
	// Only the obsolete link is released. Use the ordinary journal so timers,
	// events, calculations and live clients see the same version change.
	if err := t.captureRelation("Task", "assignee", ids); err != nil {
		return err
	}
	if _, err := t.Exec(t.ctx, "UPDATE "+objectTable("Task")+" SET "+attr("assigneeId")+"=NULL WHERE id=ANY($1::text[]::uuid[])", ids); err != nil {
		return err
	}
	if err := t.bumpRecords("Task", ids); err != nil {
		return err
	}
	changed := make(map[records.Ref]bool, len(ids))
	for _, id := range ids {
		t.history[id].revokedAssignee = true
		changed[records.Ref{Object: "Task", ID: id}] = true
	}
	return t.refreshComputations(changed)
}

// The physical membership endpoints are present even for changes from an
// inverse User or Role field. Removed members are in the journal baseline.
// Archiving a group or role leaves the physical edges in place.
func (t *recordTx) reconcileAssignmentMemberships() error {
	subjects := map[string]bool{}
	var roles, groups, sources, tasks []string
	for id, change := range t.history {
		if change.Object == "Group" || change.Object == "Role" {
			for _, user := range change.Before.Links["users"] {
				subjects[user.ID] = true
			}
			if change.Object == "Group" && (change.Action == "delete" || len(change.Before.Links["roles"]) > 0) {
				groups = append(groups, id)
			}
			if change.Object == "Role" && change.Action == "delete" {
				roles = append(roles, id)
			}
			continue
		}
		if change.Action != "update" || len(change.Before.Links) == 0 {
			continue
		}
		policy, _ := t.cat.RecordACL(change.Object, nil)
		if len(change.Before.Links[policy.AssigneeField()])+len(change.Before.Links[policy.GroupField]) == 0 {
			continue
		}
		switch {
		case change.Object == "Task" && !change.affects("assignee"):
			tasks = append(tasks, id)
		case eligibleTaskContext(t.cat, change.Object):
			sources = append(sources, id)
		}
	}
	if len(roles)+len(groups) != 0 {
		rows, err := t.Query(t.ctx, "SELECT target_id::text FROM ("+taskAssignmentMembersSQL+") members", roles, groups)
		if err != nil {
			return err
		}
		var id string
		if _, err := pgx.ForEachRow(rows, []any{&id}, func() error { subjects[id] = true; return nil }); err != nil {
			return err
		}
	}
	// Record ownership can change via either end of a relation, including
	// a workflow write. Only actual CRM roots propagate that restriction.
	if len(sources)+len(tasks) != 0 {
		rows, err := t.Query(t.ctx, `WITH RECURSIVE branch(id) AS (
			SELECT task_id FROM (`+t.taskCRMPlacements()+`) p WHERE p.context_id=ANY($1::text[]::uuid[])
			UNION SELECT child.id FROM `+objectTable("Task")+` child JOIN branch b ON child.`+attr("parentTaskId")+`=b.id)
			SELECT DISTINCT o.`+attr("assigneeId")+`::text FROM `+objectTable("Task")+` o
			WHERE `+activeKeyPredicate("Task", "o")+` o.`+attr("assigneeId")+` IS NOT NULL
			AND o.id IN (SELECT id FROM branch UNION ALL SELECT unnest($2::text[])::uuid)`, sources, tasks)
		if err != nil {
			return err
		}
		var id string
		if _, err := pgx.ForEachRow(rows, []any{&id}, func() error { subjects[id] = true; return nil }); err != nil {
			return err
		}
	}
	return t.releaseInaccessibleAssignments(sortedKeys(subjects))
}
