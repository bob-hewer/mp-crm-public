package postgres

import (
	"encoding/json"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/presentation"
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
	// Measuring start must not switch the weekday grouping from the
	// requested deadline-only projection to the unrequested start date.
	grouped, err := r.TaskWorkspace(ctx, p, tasks.Query{
		Scope: "crm", Object: "Deal", BoardID: board.ID, GroupBy: "start", Limit: 1,
		Fields: []string{"deadline"}, Measure: &presentation.Measure{Op: "min", Field: "start"},
	})
	if err != nil || len(grouped.Columns) != 1 || grouped.Columns[0].ID != "undated" ||
		grouped.Columns[0].Aggregate != "2026-03-09T00:30:00Z" || len(grouped.Items) != 1 || grouped.Items[0].Values["start"] != nil {
		t.Fatal("the measure must preserve projection and membership", grouped, err)
	}
	check("stage", first, 0, 2, draft.ID)
	check("stage", first, 1, 2, last.ID)
	check("stage", second, 0, 1, review.ID)
	// Changing the display order affects the entire column, including
	// continuations, without overwriting anyone's manual task positions.
	for offset, want := range []string{last.ID, draft.ID} {
		page, err := r.TaskWorkspace(ctx, p, tasks.Query{
			Scope: "crm", Object: "Deal", BoardID: board.ID, GroupBy: "stage", Column: first,
			Sort: []records.QuerySort{{Field: "name", Desc: true}}, Limit: 1, Offset: offset,
			Fields: []string{"stage", "status"},
		})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != want || page.Items[0].Values["name"] != nil {
			t.Fatal("sorted stage page", offset, page, err)
		}
	}
	check("stage", first, 0, 2, draft.ID)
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

func TestTaskBoardMeasureVisibility(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Task.json": {Data: []byte(`{"fields":{
			"cost":{"type":"decimal","settings":{"rules":{"visible":[{"field":"name","op":"eq","value":"Hidden"}]}}}
		}}`)},
	})
	for name, cost := range map[string]string{"A": "1.1", "B": "3", "Hidden": "90"} {
		fCreate(t, r, p, "Task", map[string]any{"name": name, "cost": cost})
	}
	for op, want := range map[string]any{"sum": "4.1", "avg": "2.05", "count": int64(2), "min": "1.1", "max": "3"} {
		page, err := r.TaskWorkspace(ctx, p, tasks.Query{
			Scope: "all", GroupBy: "status", Fields: []string{"status"}, Limit: 1,
			Measure: &presentation.Measure{Op: op, Field: "cost"},
		})
		if err != nil || len(page.Columns) != 1 || page.Columns[0].Total != 3 || page.Columns[0].Aggregate != want ||
			len(page.Items) != 1 || len(page.Items[0].Values) != 1 {
			t.Fatal("hidden values and rule inputs must stay private", op, page, err)
		}
	}
}

func TestTaskBoardViewFilterTotals(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Task.json": {Data: []byte(`{"fields":{"cost":{"type":"decimal"}}}`)},
	})
	for name, cost := range map[string]string{
		"Release mobile draft": "1", "Release mobile signed": "2", "Release web draft": "4", "Review mobile draft": "8",
	} {
		fCreate(t, r, p, "Task", map[string]any{"name": name, "cost": cost})
	}
	tab, err := r.CreateView(ctx, p, "Task", records.ViewSpec{
		Name: "Release", Scope: records.PersonalView, TaskBoard: "task:boards:all", Display: json.RawMessage(`{"mode":"board"}`),
		Filter: json.RawMessage(`{"field":"name","op":"startsWith","value":"Release"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	// Only one card is loaded. The counter and sum cover every match.
	check := func(filter json.RawMessage, search string, total int, sum string) {
		t.Helper()
		page, err := r.TaskWorkspace(ctx, p, tasks.Query{
			Scope: "all", GroupBy: "status", Fields: []string{"name", "status"}, Limit: 1,
			Filter: filter, Search: search, Measure: &presentation.Measure{Op: "sum", Field: "cost"},
		})
		if err != nil || len(page.Columns) != 1 || page.Columns[0].Total != total || page.Columns[0].Aggregate != sum ||
			len(page.Items) != 1 || total == 1 && page.Items[0].Values["name"] != "Release mobile draft" {
			t.Fatal("task cards, totals and sums must share the selection", page, err)
		}
	}
	combined := json.RawMessage(`{"op":"and","args":[` + string(tab.Filter) + `,{"field":"name","op":"contains","value":"mobile"}]}`)
	check(tab.Filter, "", 3, "7")
	check(combined, "", 2, "3")
	check(combined, "draft", 1, "1")
	check(tab.Filter, "", 3, "7")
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
