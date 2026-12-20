package postgres

import (
	"crypto/sha256"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Resolve exclusions only for the addressed list. Compound graph writes
// still have to satisfy the final assignment invariant. Self-exclusion is
// the one case where the shared list's new nonempty allowlist is pending.
func (g *recordGraph) resolveListAssignments() error {
	t := g.t
	change := t.history[g.root.ID]
	if g.root.Object != "TaskList" || change == nil || change.Action != "update" ||
		!change.affects("members", "private", "sharingEnabled") || len(g.nodes) != 1 {
		if g.listResolution != nil {
			return records.ErrInvalid
		}
		return nil
	}
	args := []any{g.root.ID}
	allowed := t.taskListAllows("tl", "o."+attr("assigneeId"))
	if g.mayLeaveList {
		var members []string
		for _, user := range g.nodes[g.root.ID].data.Relations["members"] {
			members = append(members, user.ID)
		}
		allowed = "o." + attr("assigneeId") + "=ANY(" + addArg(&args, members) + "::text[]::uuid[])"
	}
	d, err := t.decision("Task")
	if err != nil {
		return err
	}
	mask := t.scopeExpr("Task", d, d.RequiredScopes("read"), &args)
	rows, err := t.Query(t.ctx, `SELECT o.id::text,l.version,`+mask+` FROM `+objectTable("Task")+` o JOIN `+lifecycle+` l USING(id)
		JOIN `+objectTable("TaskList")+` tl ON tl.id=o.`+attr("listId")+`
		WHERE tl.id=$1 AND l.deleted_at IS NULL AND o.`+attr("assigneeId")+` IS NOT NULL
		AND NOT (`+allowed+`) ORDER BY o.id`, args...)
	if err != nil {
		return err
	}
	var item records.VersionedID
	var scope metadata.RowScopes
	var items []records.VersionedID
	revision := sha256.New()
	_, err = pgx.ForEachRow(rows, []any{&item.ID, &item.Version, &scope}, func() error {
		// Never turn a private task or a hidden assignment into a count.
		if !d.PermitsValue("read", scope, "assignee", "assigneeId") || !d.PermitsValue("read", scope, "list", "listId") {
			return taskInvalid("task_assignment")
		}
		fmt.Fprintf(revision, "%s/%d\n", item.ID, item.Version)
		items = append(items, item)
		return nil
	})
	if err != nil {
		return err
	}
	choice := g.listResolution
	if len(items) == 0 {
		if choice != nil {
			return records.ErrVersionConflict
		}
		return nil
	}
	if err := t.allow("Task", "read"); err != nil {
		return err
	}
	for _, field := range []string{"assignee", "list"} {
		if !records.ReadableField(t.cat, t.actor, "Task", field) || !t.cat.AttributeUse("Task", field+"Id").Visible {
			return taskInvalid("task_assignment")
		}
	}
	token := fmt.Sprintf("%x", revision.Sum(nil))
	if choice == nil || choice.Revision != token {
		return &records.FieldError{Object: "TaskList", Field: "members", Code: "task_list_assignments",
			Params: map[string]any{"count": len(items), "revision": token}}
	}
	var assignee any
	if choice.AssigneeID != "" {
		assignee = choice.AssigneeID
	}
	cmd := records.BatchCommand{Mode: "atomic", Action: "update", Values: map[string]any{"assigneeId": assignee}}
	if err := t.authorizeBatch("Task", cmd); err != nil {
		return err
	}
	// Keep each confirmation on its authorized task. The transaction's
	// booking check verifies the current reservation and performer versions.
	remaining := len(choice.Rebookings)
	for page := range slices.Chunk(items, records.MaxRequestRecords) {
		cmd.Items = page
		if err := t.applyPage("Task", cmd, "", 0, int64(len(page))); err != nil {
			return err
		}
		for _, task := range page {
			if rebook, ok := choice.Rebookings[task.ID]; ok {
				t.trackChange(records.Ref{Object: "Task", ID: task.ID}).rebook = &rebook
				remaining--
			}
		}
	}
	if remaining != 0 {
		return records.ErrVersionConflict
	}
	return nil
}
