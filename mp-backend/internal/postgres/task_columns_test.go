package postgres

import (
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

func TestTaskBoardColumnPages(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(scheduledDeal))
	add := func(object string, values map[string]any) records.Row {
		t.Helper()
		return fCreate(t, r, p, object, values)
	}
	deal := add("Deal", map[string]any{"name": "Session"})
	root, err := r.TaskWorkspace(ctx, p, tasks.Query{Scope: "root", Object: "Deal", ID: deal.ID})
	if err != nil || len(root.Items) != 1 {
		t.Fatal(root, err)
	}
	parent := root.Items[0].ID
	board := add("TaskBoard", map[string]any{"name": "Recording", "crmObject": "Deal"})
	stages, err := r.Query(ctx, p, "TaskStage", records.Query{Limit: 10, Sort: []records.QuerySort{{Field: "position"}}})
	if err != nil || len(stages.Items) != 4 {
		t.Fatal(stages, err)
	}
	first := stages.Items[0].ID
	second := stages.Items[1].ID
	task := func(name, stage string, position int) records.Row {
		t.Helper()
		values := map[string]any{
			"name": name, "parentTaskId": parent, "position": position, "priority": "medium", "assigneeId": p.SubjectID,
			"start": "2026-03-09T00:30:00Z", "end": "2026-03-09T01:30:00Z",
		}
		if stage != "" {
			values["boardId"], values["stageId"] = board.ID, stage
		}
		return add("Task", values)
	}
	draft := task("Draft", first, 10)
	review := task("Review", second, 20)
	last := task("Last", first, 30)
	free := task("Waiting", "", 40)
	check := func(group, column string, offset, total int, want string) {
		t.Helper()
		q := tasks.Query{Scope: "crm", Object: "Deal", BoardID: board.ID, GroupBy: group, Column: column, Limit: 1, Offset: offset,
			Fields: []string{"stage", "status", "priority", "start", "deadline", "assignee", "position"}}
		if group == "board" {
			q.BoardID = "none"
		}
		if group == "start" {
			q.TimeZone = "America/Los_Angeles"
		}
		page, err := r.TaskWorkspace(ctx, p, q)
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != want || len(page.Columns) != 1 || page.Columns[0].ID != column || page.Columns[0].Total != total {
			t.Fatal(group, column, page, err)
		}
	}
	check("stage", first, 0, 2, draft.ID)
	check("stage", first, 1, 2, last.ID)
	check("stage", second, 0, 1, review.ID)
	check("assignee", p.SubjectID, 2, 3, last.ID)
	check("start", "7", 1, 3, review.ID)
	check("priority", "option:medium", 1, 3, review.ID)
	check("board", "none", 0, 2, free.ID)
	// The board keeps the two open stages separate. A legacy status-only
	// change clears the explicit stage and uses the first matching column.
	_, err = r.Update(ctx, p, "Task", review.ID, records.Change{Version: review.Version, Values: map[string]any{"status": "in_progress"}})
	if err != nil {
		t.Fatal(err)
	}
	check("stage", first, 1, 3, review.ID)
}

func TestTaskBoardLongColumns(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, nil)
	fields := []string{"id", attr("name"), attr("createdAt"), attr("updatedAt"), attr("createdById"), attr("updatedById"), attr("status"), attr("position")}
	stmt := `WITH data AS MATERIALIZED (SELECT gen_random_uuid() id,n FROM generate_series(1,2001) n),
 ids AS (INSERT INTO ` + accountIdentities + `(id,object_key) SELECT id,'Task' FROM data RETURNING id),
 versions AS (INSERT INTO ` + lifecycle + `(id,version) SELECT id,1 FROM ids)
 INSERT INTO ` + objectTable("Task") + "(" + strings.Join(fields, ",") + `)
 SELECT id,'Task '||n,now(),now(),$1,$1,CASE WHEN n=1 THEN 'in_progress' ELSE 'open' END,n FROM data`
	if _, err := pool.Exec(ctx, stmt, p.SubjectID); err != nil {
		t.Fatal(err)
	}
	query := tasks.Query{Scope: "unassigned", GroupBy: "status", Fields: []string{"name", "position", "status"}, Limit: 30}
	first, err := r.TaskWorkspace(ctx, p, query)
	if err != nil || len(first.Items) != 31 || len(first.Columns) != 2 || first.Columns[1].ID != "open" ||
		first.Columns[1].Total != 2000 || first.Columns[1].NextOffset == nil || *first.Columns[1].NextOffset != 30 || first.Items[30].Values["name"] != "Task 31" {
		t.Fatal("first page counts", first, err)
	}
	query.Column = "in_progress"
	short, err := r.TaskWorkspace(ctx, p, query)
	if err != nil || len(short.Items) != 1 || short.Items[0].ID != first.Items[0].ID || len(short.Columns) != 1 ||
		short.Columns[0].Total != 1 || short.Columns[0].Revision != first.Columns[0].Revision {
		t.Fatal("short column must match the full board", short, err)
	}
	query.Column, query.Offset = "open", *first.Columns[1].NextOffset
	second, err := r.TaskWorkspace(ctx, p, query)
	if err != nil || len(second.Items) != 30 || len(second.Columns) != 1 || second.Columns[0].Revision != first.Columns[1].Revision ||
		second.Items[0].Values["name"] != "Task 32" || second.Items[29].Values["name"] != "Task 61" {
		t.Fatal("continuation", second, err)
	}
	task := second.Items[0]
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{{ID: task.ID, Version: task.Version, Values: map[string]any{"position": 0}}}, false); err != nil {
		t.Fatal(err)
	}
	changed, err := r.TaskWorkspace(ctx, p, query)
	if err != nil || len(changed.Columns) != 1 || changed.Columns[0].Revision == first.Columns[1].Revision || changed.Columns[0].Total != 2000 ||
		len(changed.Items) != 30 || changed.Items[0].ID != first.Items[30].ID {
		t.Fatal("same count, different order", changed, err)
	}
}
