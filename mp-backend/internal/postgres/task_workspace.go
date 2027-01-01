package postgres

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

var _ tasks.Repository = (*RecordRepository)(nil)

func (r *RecordRepository) TaskWorkspace(ctx context.Context, p access.Principal, q tasks.Query) (tasks.Page, error) {
	if !q.Valid() || q.Search != "" && !validSearch(q.Search) {
		return tasks.Page{}, records.ErrInvalid
	}
	if q.Limit == 0 {
		q.Limit = records.DefaultPageSize
	}
	var page tasks.Page
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow("Task", "read"); err != nil {
			return err
		}
		query := records.Query{
			Filter: q.Filter, Search: q.Search,
			Fields: q.Fields, RelatedFields: q.RelatedFields,
			IncludeAvatar: q.IncludeAvatar, IncludeCover: q.IncludeCover,
			Limit: q.Limit, LiveOffset: q.Offset, IncludeTotal: q.IncludeTotal,
		}
		plan, err := t.querySelection("Task", &query)
		if err != nil {
			return err
		}
		// Project the same field hints as a live CRM list without returning
		// the extra attributes needed to evaluate a visibility rule.
		t.enableLiveRules("Task", &plan)
		plan.displayAssignments = r.transaction == nil && p.KeyID == ""
		var required []string
		switch q.Scope {
		case "inbox":
			// Only ordinary Inbox membership depends on the list. A pending
			// assignment remains visible under its own row and assignee checks.
			list := t.visibleTaskAttribute("listId", &plan.args)
			plan.from += " AND ((" + list + " AND o." + attr("listId") + " IS NULL AND " + t.excludeTaskCRMBranches("") +
				") OR EXISTS(SELECT FROM " + workflowRuns + " wr WHERE wr.task_id=o.id AND wr.assignee=" + addArg(&plan.args, p.SubjectID) + "))"
		case "digest", "mine", "unassigned":
			required = []string{"assigneeId"}
			if q.Scope == "unassigned" {
				plan.from += " AND o." + attr("assigneeId") + " IS NULL"
			} else {
				plan.from += " AND o." + attr("assigneeId") + "=" + addArg(&plan.args, p.SubjectID)
			}
			if q.Scope != "mine" {
				required = append(required, "status")
				plan.from += " AND o." + attr("status") + " NOT IN ('cancelled','completed')"
			}
			if q.Scope == "digest" {
				if err := t.scopeTaskDigest(&plan); err != nil {
					return err
				}
			}
		case "overdue":
			required = []string{"status", "deadline", "end"}
			plan.from += " AND o." + attr("status") + " NOT IN ('cancelled','completed') AND COALESCE(o." +
				attr("deadline") + ",o." + attr("end") + ")<" + addArg(&plan.args, t.evaluationTime)
		case "children", "list", "board":
			field := map[string]string{"list": "listId", "board": "boardId", "children": "parentTaskId"}[q.Scope]
			obj := map[string]string{"list": "TaskList", "board": "TaskBoard", "children": "Task"}[q.Scope]
			if err := t.readableTarget(records.Ref{Object: obj, ID: q.ID}); err != nil {
				return err
			}
			required = []string{field}
			plan.from += " AND o." + attr(field) + "=" + addArg(&plan.args, q.ID)
		case "openChildren", "openPredecessors":
			// These are navigation targets, never proof that a transition is
			// allowed. The graph validator also sees inaccessible blockers.
			relation, inverse := "subtasksIds", "parentTaskId"
			if q.Scope == "openPredecessors" {
				relation, inverse = "predecessorsIds", "successorsIds"
			}
			if err := t.planningRead("Task", []string{q.ID}, relation); err != nil {
				return err
			}
			required = []string{inverse, "status"}
			plan.from += " AND o." + attr("status") + " NOT IN ('completed','cancelled')"
			source := addArg(&plan.args, q.ID)
			if q.Scope == "openChildren" {
				plan.from += " AND o." + attr("parentTaskId") + "=" + source
			} else {
				plan.from += " AND EXISTS (SELECT FROM " + edgeTable("Task", "predecessors") +
					" e WHERE e.source_id=" + source + " AND e.target_id=o.id)"
			}
		case "crm":
			if q.ExcludeRoots {
				plan.from += " AND NOT EXISTS (SELECT FROM " + taskContexts + " c WHERE c.task_id=o.id AND c.crm_root)"
			}
			if err := t.scopeCRMTasks(&plan, q.Object); err != nil {
				return err
			}
		case "subtree":
			if err := t.readableTarget(records.Ref{Object: "Task", ID: q.ID}); err != nil {
				return err
			}
			anchor := addArg(&plan.args, q.ID) + "::uuid"
			plan.from += " AND o.id<>" + anchor + " AND " + t.inTaskTree(&plan, "SELECT "+anchor)
		case "card", "root":
			source := records.Ref{Object: q.Object, ID: q.ID}
			if !t.cat.TasksEnabled(q.Object) {
				return records.ErrInvalid
			}
			if err := t.taskContextAccess(source, false); err != nil {
				return err
			}
			context := addArg(&plan.args, q.ID)
			roots := "SELECT task_id FROM " + taskContexts + " WHERE crm_root AND context_id=" + context
			if q.Scope == "root" {
				plan.from += " AND o.id IN (" + roots + ")"
			} else {
				// Ordinary references from unrelated tasks do not place those
				// tasks in the CRM record's subtask tree.
				plan.from += " AND o.id NOT IN (" + roots + ") AND " + t.inTaskTree(&plan, roots)
			}
		case "context":
			if err := t.taskContextAccess(records.Ref{Object: q.Object, ID: q.ID}, false); err != nil {
				return err
			}
			plan.from += " AND EXISTS (SELECT FROM " + taskContexts + " tc WHERE tc.task_id=o.id AND tc.context_id=" + addArg(&plan.args, q.ID) + ")"
		}
		if q.BoardID != "" {
			required = append(required, "boardId")
			if q.BoardID == "none" {
				plan.from += " AND o." + attr("boardId") + " IS NULL"
			} else {
				if err := t.readableTarget(records.Ref{Object: "TaskBoard", ID: q.BoardID}); err != nil {
					return err
				}
				plan.from += " AND o." + attr("boardId") + "=" + addArg(&plan.args, q.BoardID)
			}
		}
		from, to, err := q.Window(t.evaluationTime)
		if err != nil {
			return err
		}
		if !to.IsZero() {
			required = append(required, "start", "end")
			first, last := addArg(&plan.args, from), addArg(&plan.args, to)
			start, end := "o."+attr("start"), "o."+attr("end")
			// A point event at the lower bound is visible, an interval
			// ending at that instant belongs to the preceding period.
			match := start + "<" + last + " AND (" + end + ">" + first + " OR " + start + ">=" + first + ")"
			if q.Scope == "today" || q.Scope == "week" {
				required = append(required, "deadline")
				match += " OR (o." + attr("deadline") + ">=" + first + " AND o." + attr("deadline") + "<" + last + ")"
			}
			plan.from += " AND (" + match + ")"
		}
		if q.DeadlineWeek {
			first, last, err := q.DeadlineWindow(t.evaluationTime)
			if err != nil {
				return err
			}
			// Intersect with the original list before counting and paging.
			// The read guard applies to NULL too, including backlog entries.
			required = append(required, "deadline")
			due := "o." + attr("deadline")
			plan.from += " AND (" + due + " IS NULL OR (" + due + ">=" + addArg(&plan.args, first) +
				" AND " + due + "<" + addArg(&plan.args, last) + "))"
		}
		for _, a := range t.cat.Attributes("Task") {
			if slices.Contains(required, a.Key) {
				guard, err := t.visibleAt("Task", a, plan.mask, &plan.args)
				if err != nil {
					return err
				}
				plan.from += " AND " + guard
			}
		}
		// Keep the workspace's offset contract while sharing the record
		// reader's related field permissions and page byte budget.
		// Omitted order keeps the shared task positions. An explicitly
		// empty automatic order uses the ordinary ascending ID tie breaker.
		if q.Sort != nil {
			query.Sort = q.Sort
		} else if t.decisions["Task"].PermitsValue("read", metadata.ScopeAll, "position", "position") {
			query.Sort = []records.QuerySort{{Field: "position"}}
		}
		if q.GroupBy != "" {
			if err := t.taskBoardPage(q, query, plan, &page); err != nil {
				return err
			}
		} else {
			result, err := t.pageFromSelection("Task", query, plan)
			if err != nil {
				return err
			}
			if result.NextCursor != "" {
				next := q.Offset + len(result.Items)
				page.NextOffset = &next
			}
			page.Items, page.Total = result.Items, result.Total
			if q.TreeSections {
				if err := t.taskTreeSections(plan, &page); err != nil {
					return err
				}
			}
		}
		var assigned []string
		for _, row := range page.Items {
			if row.Values["assigneeId"] == p.SubjectID {
				assigned = append(assigned, row.ID)
			}
		}
		if len(assigned) == 0 {
			return nil
		}
		unseen, err := t.Query(ctx, "SELECT id::text FROM "+taskState+" WHERE id=ANY($1::text[]::uuid[]) AND assignee=$2 AND seen_at IS NULL ORDER BY id", assigned, p.SubjectID)
		if err != nil {
			return err
		}
		defer unseen.Close()
		for unseen.Next() {
			var id string
			if err := unseen.Scan(&id); err != nil {
				return err
			}
			page.Unseen = append(page.Unseen, id)
		}
		return unseen.Err()
	})
	if err != nil {
		return tasks.Page{}, err
	}
	return page, nil
}

// Either visible field can include a task. Keep each row's access check
// inside its own condition so a hidden value never affects membership.
func (t *recordTx) scopeTaskDigest(plan *selection) error {
	var matches []string
	for _, a := range t.cat.Attributes("Task") {
		if a.Key != "deadline" && a.Key != "reminderOffsets" {
			continue
		}
		guard, err := t.visibleAt("Task", a, plan.mask, &plan.args)
		if errors.Is(err, records.ErrInvalid) {
			continue
		}
		if err != nil {
			return err
		}
		match := "o." + attr(a.Key)
		if a.Key == "deadline" {
			match += "<=" + addArg(&plan.args, t.evaluationTime) + "::timestamptz+interval '24 hours'"
		} else {
			day := "day:" + t.evaluationTime.UTC().Format(time.DateOnly)
			match += " ? " + addArg(&plan.args, day)
		}
		matches = append(matches, "("+guard+" AND "+match+")")
	}
	if len(matches) == 0 {
		return records.ErrInvalid
	}
	plan.from += " AND (" + strings.Join(matches, " OR ") + ")"
	return nil
}

// Preview rolls back before the journal checks task constraints. Validate
// the same pending task graph for direct edits and mirrored pipeline changes.
func (t *recordTx) previewTaskChanges() error {
	if err := t.syncBookingAssignees(); err != nil {
		return err
	}
	if err := t.autoBookTasks(); err != nil {
		return err
	}
	if err := t.validateTaskChanges(); err != nil {
		return err
	}
	if err := t.scheduleTasks(true); err != nil {
		return err
	}
	return t.validateResourceTasks(false)
}

var errTaskPreview = errors.New("discard task preview")

// Apply the complete user-selected resolution in one transaction. Each
// participant has its own record version, permissions and normal graph hooks.
// The candidate can temporarily violate a dependency between two edits.
func (r *RecordRepository) TaskPlan(ctx context.Context, p access.Principal, edits []tasks.Edit, preview bool) (tasks.Page, error) {
	if !tasks.ValidEdits(edits) || preview && r.transaction != nil {
		return tasks.Page{}, records.ErrInvalid
	}
	var page tasks.Page
	err := r.runMutation(ctx, p, "Task", func(t *recordTx) error {
		// Check all submitted versions in a single graph. An earlier edit can
		// itself change a later participant's inverse collections and version.
		ids := make([]string, 0, len(edits))
		first := records.Row{ID: edits[0].ID, Version: edits[0].Version}
		graph, err := records.NewGraphWithRoots(t.cat, "Task", first, len(edits))
		if err != nil {
			return err
		}
		for i, edit := range edits {
			node := graph.Root()
			if i > 0 {
				node, err = graph.Track("Task", records.Row{ID: edit.ID, Version: edit.Version})
				if err != nil {
					return err
				}
			}
			if err = node.Assign(edit.Values); err != nil {
				return err
			}
			ids = append(ids, edit.ID)
		}
		plan := t.newGraph(graph.Root().Ref())
		plan.batchRoots = ids
		if _, err = plan.persistGraph(graph); err != nil {
			return err
		}
		for _, edit := range edits {
			if edit.Rebook != nil {
				if edit.Values["assigneeId"] == nil || edit.BookingBacklog {
					return records.ErrInvalid
				}
				t.trackChange(records.Ref{Object: "Task", ID: edit.ID}).rebook = edit.Rebook
			}
			if edit.BookingBacklog {
				t.trackChange(records.Ref{Object: "Task", ID: edit.ID}).bookingBacklog = true
			}
		}
		if preview {
			if err := t.previewTaskChanges(); err != nil {
				return err
			}
		}
		rows, err := t.readMany("Task", ids)
		if err != nil {
			return err
		}
		if len(rows) != len(ids) {
			return records.ErrForbidden
		}
		byID := map[string]records.Row{}
		for _, row := range rows {
			byID[row.ID] = row
		}
		page.Items = make([]records.Row, 0, len(ids))
		for _, id := range ids {
			page.Items = append(page.Items, byID[id])
		}
		if preview {
			return errTaskPreview
		}
		return nil
	})
	if err != nil && !errors.Is(err, errTaskPreview) {
		return tasks.Page{}, err
	}
	return page, nil
}

func (r *RecordRepository) TaskSeen(ctx context.Context, p access.Principal, id string, version int64) error {
	if !records.ValidID(id) || version < 1 {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, "Task", func(t *recordTx) error {
		row, err := t.read(records.Ref{Object: "Task", ID: id})
		if err != nil {
			return err
		}
		if row.Version != version {
			return records.ErrVersionConflict
		}
		if row.Values["assigneeId"] != p.SubjectID {
			return records.ErrForbidden
		}
		tag, err := t.Exec(ctx, "UPDATE "+taskState+" SET seen_at=coalesce(seen_at,statement_timestamp()) WHERE id=$1 AND assignee=$2", id, p.SubjectID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return records.ErrConflict
		}
		// A read receipt does not advance the record version.
		return t.advancePresentation("live.tasks", p.SubjectID)
	})
}

func (t *recordTx) taskContextObject(object string) bool {
	return eligibleTaskContext(t.cat, object)
}

func eligibleTaskContext(c *metadata.Catalog, object string) bool {
	return metadata.ValidObjectKey(object) && c.ObjectUse(object).ManualRelationTarget && object != "User" && object != "Group" && object != "Role"
}

func (t *recordTx) visibleTaskAttribute(key string, args *[]any) string {
	for _, a := range t.cat.Attributes("Task") {
		if a.Key == key {
			if visible, err := t.queryVisibility("Task", a, args); err == nil {
				return visible
			}
			break
		}
	}
	return "FALSE"
}

// Traverse only readable tasks and visible parent links. Apply the workspace
// filters (dates, board, etc.) afterwards so a parent outside the window
// doesn't hide a matching child. UNION also terminates on repeated IDs.
func (t *recordTx) inTaskTree(plan *selection, roots string) string {
	read := t.scopeFilter("Task", t.decisions["Task"], "read", &plan.args)
	parent := t.visibleTaskAttribute("parentTaskId", &plan.args)
	return `o.id IN (WITH RECURSIVE visible AS NOT MATERIALIZED (
		SELECT o.id, CASE WHEN ` + parent + ` THEN o.` + attr("parentTaskId") + ` END AS parent
		FROM ` + objectTable("Task") + ` o JOIN ` + lifecycle + ` l USING(id)
		WHERE l.deleted_at IS NULL AND ` + read + `
	), tree(id) AS (
		SELECT id FROM visible WHERE id IN (` + roots + `)
		UNION SELECT v.id FROM visible v JOIN tree ON v.parent=tree.id
	) SELECT id FROM tree)`
}

func (t *recordTx) scopeCRMTasks(plan *selection, object string) error {
	if !taskBoardObject(t.cat, object) {
		return records.ErrInvalid
	}
	if err := t.allow(object, "read"); err != nil {
		return err
	}
	// Older imports can place a task directly in a workspace, with no
	// record link. An explicitly linked, trashed owner is not a placement.
	permitted := t.scopeFilter(object, t.decisions[object], "read", &plan.args)
	source := addArg(&plan.args, object)
	roots := "SELECT p.task_id FROM (" + t.taskCRMPlacements() + ") p WHERE p.object_key=" + source +
		" AND (p.context_id IS NULL OR EXISTS (SELECT FROM " + objectTable(object) + " o JOIN " + lifecycle +
		" l ON l.id=o.id WHERE o.id=p.context_id AND l.deleted_at IS NULL AND " + permitted + "))"
	plan.from += " AND " + t.inTaskTree(plan, roots)
	if _, _, exists := t.cat.RecordField("Task", "importedLocationObject"); exists {
		plan.from += " AND (o." + attr("importedLocation") + " IS NULL OR o." + attr("importedLocationObject") + "=" + source + ")"
	}
	return nil
}

func (t *recordTx) taskContextAccess(target records.Ref, edit bool) error {
	if !records.ValidID(target.ID) || !t.taskContextObject(target.Object) {
		return records.ErrInvalid
	}
	if err := t.readableTarget(target); err != nil {
		return err
	}
	if edit {
		return t.checkAccess(target, "relate", nil)
	}
	return nil
}

func (t *recordTx) checkTaskContextUpdate(task records.Ref) error {
	if err := t.readableTarget(task); err != nil {
		return err
	}
	if err := t.checkAccess(task, "relate", nil); err != nil {
		return err
	}
	return t.checkAccess(task, "update", nil)
}

// Apply an idempotent membership delta without moving the task. Owning
// relations are managed exclusively by the CRM root synchronizer.
func (r *RecordRepository) TaskContext(ctx context.Context, p access.Principal, id string, version int64, target records.Ref, remove bool) error {
	if !records.ValidID(id) || version < 1 {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, "Task", func(t *recordTx) error {
		task := records.Ref{Object: "Task", ID: id}
		if err := t.taskContextAccess(target, true); err != nil {
			return err
		}
		if err := t.checkTaskContextUpdate(task); err != nil {
			return err
		}
		current, err := t.recordVersion(task, true)
		if err != nil {
			return err
		}
		if current != version {
			return records.ErrVersionConflict
		}
		link, err := t.taskContextLink(id)
		if err != nil {
			return err
		}
		if link.owner || link.imported != "" && (remove || link.target.ID != "" || target.Object != link.imported) {
			return records.ErrForbidden
		}
		stmt := "INSERT INTO " + taskContexts + " (task_id,context_id) VALUES($1,$2) ON CONFLICT DO NOTHING"
		if remove {
			stmt = "DELETE FROM " + taskContexts + " WHERE task_id=$1 AND context_id=$2 AND NOT crm_root"
		}
		tag, err := t.Exec(ctx, stmt, id, target.ID)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		if link.imported == "" {
			// Ordinary links change both projections without a record edit.
			return t.advancePresentation("live.tasks", "")
		}
		if err = t.checkTaskAssignments(nil, []string{id}); err != nil {
			return err
		}
		return bumpRecordACLRevision(ctx, t.Tx)
	})
}
