package postgres

import (
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// Include the task's own placements and follow the proposed first hop.
// A new task may have an explicit CRM context before a root exists.
func (t *recordTx) assigneeContexts(id string, parents []records.Ref, context records.Ref) ([]records.Ref, error) {
	var parent any
	if len(parents) != 0 {
		parent = parents[0].ID
	}
	query := `WITH RECURSIVE lineage(id) AS (
		SELECT $2::uuid
		UNION SELECT ancestor.` + attr("parentTaskId") + ` FROM ` + objectTable("Task") + ` ancestor JOIN lineage l ON ancestor.id=l.id
	)
	SELECT DISTINCT COALESCE(p.object_key,''),COALESCE(p.context_id::text,'')
	FROM (` + t.taskCRMPlacements() + `) p WHERE p.task_id=$1 OR p.task_id IN (SELECT id FROM lineage)`
	rows, err := t.Query(t.ctx, query, id, parent)
	if err != nil {
		return nil, err
	}
	targets, err := pgx.CollectRows(rows, pgx.RowToStructByPos[records.Ref])
	if context.ID != "" {
		targets = append(targets, context)
	}
	return targets, err
}

// A candidate becomes the assignee, but custom task ownership may still
// require that candidate to be the creator, another owner or a group member.
// Resolve the common owner and group links once for all candidate roles.
func (t *recordTx) assigneeOwnership(graph *records.Graph) (owners, groups []records.Ref, err error) {
	task := graph.Root()
	d := t.decisions["Task"]
	if field := d.AssigneeField(); field != "assignee" {
		owners = []records.Ref{{Object: "User", ID: t.actor.SubjectID}}
		if !task.IsDraft() {
			if owners, err = t.members(task.Ref(), "createdBy"); err != nil {
				return nil, nil, err
			}
		}
		if field != "" {
			other, err := t.proposedLinks(graph, task.Ref(), task.IsDraft(), field)
			if err != nil {
				return nil, nil, err
			}
			owners = append(owners, other...)
		}
	}
	if d.GroupField != "" {
		groups, err = t.proposedLinks(graph, task.Ref(), task.IsDraft(), d.GroupField)
	}
	return owners, groups, err
}

// Resolve active memberships together, before applying the caller's User
// filters, cursor or count. A task assignee is an owner on the factory ACL.
// Narrow CRM grants still have to cover the particular owning record.
func (t *recordTx) scopeTaskAssignees(plan *selection, graph *records.Graph, links func(string) ([]records.Ref, error), context records.Ref) error {
	lists, err := links("list")
	if err != nil {
		return err
	}
	parents, err := links("parentTask")
	if err != nil {
		return err
	}
	owners, groups, err := t.assigneeOwnership(graph)
	if err != nil {
		return err
	}
	targets, err := t.assigneeContexts(graph.Root().Ref().ID, parents, context)
	if err != nil {
		return err
	}
	query := `SELECT u.id::text,a.user_id IS NOT NULL,m.groups,m.roles FROM ` + activeHuman + `
		LEFT JOIN ` + administrators + ` a ON a.user_id=u.id CROSS JOIN LATERAL (
			` + membershipFor("u.id") + `
			SELECT ARRAY(SELECT id::text FROM groups) groups,` + membershipRoles + ` roles
		) m WHERE u.id<>$1`
	args := []any{iam.SystemUserID}
	if len(lists) > 0 {
		// A private list invitee may see the owner but not other invitees.
		owner, viewer := t.taskListOwner("tl"), addArg(&args, t.actor.SubjectID)
		query += " AND EXISTS (SELECT FROM " + objectTable("TaskList") + " tl WHERE tl.id=" + addArg(&args, lists[0].ID) +
			" AND " + t.taskListAllows("tl", "u.id") + " AND (tl." + attr("private") + " IS NOT TRUE OR " +
			owner + "=" + viewer + " OR u.id IN (" + viewer + "," + owner + ")))"
	}
	rows, err := t.Query(t.ctx, query, args...)
	if err != nil {
		return err
	}
	var eligible []string
	var batch pgx.Batch
	var subject string
	var member access.Membership
	var roles []string
	_, err = pgx.ForEachRow(rows, []any{&subject, &member.Administrator, &member.Groups, &roles}, func() error {
		member.Roles = assignedRoles(roles)
		d, ok := t.cat.RecordPermissions("Task", member)
		mask := metadata.ScopeAll
		if d.AssigneeField() == "assignee" || slices.Contains(owners, records.Ref{Object: "User", ID: subject}) {
			mask |= metadata.ScopeOwn
		}
		if slices.ContainsFunc(groups, func(group records.Ref) bool {
			return group.Object == "Group" && slices.Contains(member.Groups, group.ID)
		}) {
			mask |= metadata.ScopeGroup
		}
		if !ok || !d.Permits("read", mask, "") || len(targets) != 0 && !t.cat.AllowsResource("admin", "crm", "read", member) {
			return nil
		}
		reader := recordTx{recordModel: t.recordModel, actor: iam.Principal{SubjectID: subject}}
		var checks []string
		var values []any
		for _, target := range targets {
			d, ok := t.taskCRMReader(target.Object, member)
			if !ok {
				return nil
			}
			if target.ID != "" && d.Scopes("read")&metadata.ScopeAll == 0 {
				checks = append(checks, "EXISTS(SELECT FROM "+objectTable(target.Object)+" o WHERE o.id="+addArg(&values, target.ID)+
					" AND "+reader.scopeFilter(target.Object, d, "read", &values)+")")
			}
		}
		if len(checks) == 0 {
			eligible = append(eligible, subject)
			return nil
		}
		id := subject
		batch.Queue("SELECT "+strings.Join(checks, " AND "), values...).QueryRow(func(row pgx.Row) error {
			var allowed bool
			if err := row.Scan(&allowed); err != nil {
				return err
			}
			if allowed {
				eligible = append(eligible, id)
			}
			return nil
		})
		return nil
	})
	if err != nil {
		return err
	}
	if batch.Len() > 0 {
		if err := t.SendBatch(t.ctx, &batch).Close(); err != nil {
			return err
		}
	}
	plan.from += " AND o.id=ANY(" + addArg(&plan.args, eligible) + "::text[]::uuid[])"
	return nil
}
