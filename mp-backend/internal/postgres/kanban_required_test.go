package postgres

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

const requiredColumns = `{
  "fields":{
    "status":{"type":"enum","settings":{"options":["new","paid"]}},
    "balance":{"type":"integer"},
    "amount":{"type":"integer"}
  },
  "settings":{"kanbanColumns":[
    {"field":"status","key":"new","exitRequired":["amount","balance"]},
    {"field":"status","key":"paid","required":["balance"]}
  ]}
}`

func TestKanbanEntryRequired(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(requiredColumns))
	values := map[string]any{"name": "Payment", "status": "paid"}
	_, err := r.Create(ctx, p, "Deal", records.Change{Values: values})
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Field != "balance" || issues[0].Code != "required" {
		t.Fatal("creation", issues, err)
	}
	values["balance"] = 0
	row := fCreate(t, r, p, "Deal", values)
	if _, err = r.Update(ctx, p, "Deal", row.ID, records.Change{Version: 1, Values: map[string]any{"balance": nil, "status": "paid"}}); err != nil {
		t.Fatal("same column", err)
	}
	if _, err = r.Update(ctx, p, "Deal", row.ID, records.Change{Version: 2, Values: map[string]any{"status": "new"}}); err != nil {
		t.Fatal(err)
	}
	_, err = r.Update(ctx, p, "Deal", row.ID, records.Change{Version: 3, Values: map[string]any{"status": "paid"}})
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Field != "balance" {
		t.Fatal("return must enforce entry only by default", issues, err)
	}
}

func TestKanbanRequiredMove(t *testing.T) {
	ctx := t.Context()
	spec := strings.Replace(requiredColumns, `"fields":{`, `"fields":{"note":{"type":"short_text","settings":{"rules":{"required":[{"field":"status","op":"eq","value":"paid"}]}}},`, 1)
	base, pool, p := recordFixture(t, pipelineFiles(spec))
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryRequired: true, ExitRequired: true})
	r := db.Records(base.snapshot)
	type values = map[string]any
	row := fCreate(t, r, p, "Deal", values{"name": "Payment", "status": "new", "amount": 0})
	move := presentation.BoardMove{Target: presentation.Target{Object: "Deal", ID: row.ID, Version: 1}, GroupBy: "status", Value: "paid", Position: &presentation.BoardPosition{BoardVersion: 1}}
	reject := func(err error) {
		t.Helper()
		issues := records.ValidationIssues(err)
		if len(issues) != 2 || issues[0].Field != "note" || issues[1].Field != "balance" || issues[0].Code != "required" || issues[1].Code != "required" {
			t.Fatal("expected independent and combined column requirements", issues, err)
		}
	}
	_, err := r.ValidateEdits(ctx, p, records.Node{Object: "Deal", ID: row.ID, Version: 1, Values: values{"status": "paid"}}, nil, nil)
	reject(err)
	_, err = r.MoveBoard(ctx, p, move)
	reject(err)
	move.Values = values{"balance": 0, "note": "Paid"}
	move.Position.Before = fCreate(t, r, p, "Deal", values{"name": "Other", "status": "new"}).ID
	if _, err := r.MoveBoard(ctx, p, move); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("bad anchor", err)
	}
	unchanged, err := r.Get(ctx, p, "Deal", row.ID)
	if err != nil || unchanged.Values["balance"] != nil || unchanged.Values["note"] != nil || unchanged.Values["status"] != "new" || unchanged.Version != 1 {
		t.Fatal(unchanged, err)
	}
	move.Position.Before = ""
	result, err := r.MoveBoard(ctx, p, move)
	if err != nil || result.Values["note"] != "Paid" || result.Values["balance"] == nil || result.Values["status"] != "paid" || result.Version != 2 {
		t.Fatal(result, err)
	}
}

func TestKanbanPipelineRequiredOnReopen(t *testing.T) {
	ctx := t.Context()
	spec := strings.Replace(pipelineDeal, `"kind":"start"`, `"kind":"start","required":["note"]`, 1)
	r, _, p := recordFixture(t, pipelineFiles(spec))
	reject := func(err error) {
		t.Helper()
		if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Field != "note" || issues[0].Code != "required" {
			t.Fatal("missing start requirement", issues, err)
		}
	}
	values := map[string]any{"name": "Reopen"}
	_, err := r.Create(ctx, p, "Deal", records.Change{Values: values})
	reject(err)
	values["note"] = "Original"
	row := fCreate(t, r, p, "Deal", values)
	ref := records.Ref{Object: "Deal", ID: row.ID}
	cmd := pipelines.Command{Version: 1, ModelRevision: r.snapshot().Digest(), To: "lost", Values: map[string]any{"note": nil}}
	if _, err := r.Transition(ctx, p, ref, cmd, false); err != nil {
		t.Fatal(err)
	}
	cmd.To, cmd.Version, cmd.Values = "new", 2, nil
	for _, preview := range []bool{true, false} {
		_, err := r.Transition(ctx, p, ref, cmd, preview)
		reject(err)
	}
	cmd.Values = map[string]any{"note": "Again"}
	if saved, err := r.Transition(ctx, p, ref, cmd, false); err != nil || saved.Version != 3 || saved.Values["stage"] != "new" {
		t.Fatal(saved, err)
	}
}

func TestKanbanPipelineRequired(t *testing.T) {
	ctx := t.Context()
	spec := strings.NewReplacer(
		`"kind":"start"`, `"kind":"start","exitRequired":["approved","amount"]`,
		`"kind":"normal"`, `"kind":"normal","required":["amount","reason","owner"]`,
	).Replace(pipelineDeal)
	base, pool, p := recordFixture(t, pipelineFiles(spec))
	row := fCreate(t, base, p, "Deal", map[string]any{"name": "Purchase"})
	ref := records.Ref{Object: "Deal", ID: row.ID}
	cmd := pipelines.Command{To: "work", Version: 1, ModelRevision: base.snapshot().Digest()}
	for _, test := range []struct {
		entry, exit bool
		want        string
	}{
		{false, false, "amount"}, {false, true, "approved,amount"}, {true, false, "amount,reason"}, {true, true, "approved,amount,reason"},
	} {
		db := &Service{sessionPool: pool}
		db.ConfigureKanban(records.KanbanCapabilities{EntryRequired: test.entry, ExitRequired: test.exit})
		r := db.Records(base.snapshot)
		for _, preview := range []bool{true, false} {
			_, err := r.Transition(ctx, p, ref, cmd, preview)
			var missing []string
			for _, issue := range records.ValidationIssues(err) {
				if issue.Code == "required" {
					missing = append(missing, issue.Field)
				}
			}
			if strings.Join(missing, ",") != test.want {
				t.Fatal(test, preview, missing, err)
			}
		}
		state, err := r.Pipeline(ctx, p, ref, 0)
		if err != nil || state.Stage != "new" || state.Version != 1 || len(state.History) != 1 {
			t.Fatal(state, err)
		}
	}
	cmd.Values = map[string]any{"amount": 100, "reason": "OK"}
	if saved, err := base.Transition(ctx, p, ref, cmd, false); err != nil || saved.Values["ownerId"] != p.SubjectID {
		t.Fatal("exit disabled or effect lost", saved, err)
	}
}

func TestKanbanTaskRequired(t *testing.T) {
	ctx := t.Context()
	base, pool, p := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryRequired: true, ExitRequired: true})
	r := db.Records(base.snapshot)
	type values = map[string]any
	board := fCreate(t, r, p, "TaskBoard", values{"name": "Review", "requireOutcome": true})
	stage := func(name, status string, rules records.ColumnRules) records.Row {
		t.Helper()
		row, err := r.Create(ctx, p, "TaskStage", records.Change{Values: values{"name": name, "boardId": board.ID, "outcome": status}, ColumnRules: &rules})
		if err != nil {
			t.Fatal(name, err)
		}
		return row
	}
	src := stage("Queue", "open", records.ColumnRules{ExitRequired: json.RawMessage(`["reminderMinutes","allDay"]`)})
	dst := stage("Done", "completed", records.ColumnRules{Required: json.RawMessage(`["deadline","reminderMinutes"]`)})
	task := fCreate(t, r, p, "Task", values{"name": "Approval", "boardId": board.ID, "stageId": src.ID})
	if old, err := base.Get(ctx, p, "TaskStage", src.ID); err != nil || old.ColumnRules == nil || old.ColumnRules.ExitRequired != nil {
		t.Fatal(old, err)
	}
	if _, err := base.Update(ctx, p, "TaskStage", src.ID, records.Change{Version: src.Version, Values: values{"name": "Waiting"}}); err != nil {
		t.Fatal(err)
	}
	if restored, err := r.Get(ctx, p, "TaskStage", src.ID); err != nil || restored.ColumnRules == nil || restored.ColumnRules.ExitRequired == nil {
		t.Fatal(restored, err)
	}
	if _, err := r.Create(ctx, p, "Task", records.Change{Values: values{"name": "Skip", "boardId": board.ID, "stageId": dst.ID}}); len(records.ValidationIssues(err)) < 2 {
		t.Fatal("creation skipped stage requirements", err)
	}
	_, err := r.Update(ctx, p, "Task", task.ID, records.Change{Version: 1, Values: values{"status": "completed"}})
	if issues := records.ValidationIssues(err); len(issues) != 3 || issues[2].Code != "task_outcome" || issues[2].ID != task.ID {
		t.Fatal("implicit completion stage", issues, err)
	}
	edits := []tasks.Edit{{ID: task.ID, Version: 1, Values: values{"stageId": dst.ID}}}
	for _, preview := range []bool{true, false} {
		_, err := r.TaskPlan(ctx, p, edits, preview)
		issues := records.ValidationIssues(err)
		if len(issues) != 3 || issues[0].Field != "reminderMinutes" || issues[1].Field != "deadline" || issues[2].Code != "task_outcome" {
			t.Fatal("one missing-field set including board requirement", issues, err)
		}
	}
	edits[0].Values["reminderMinutes"] = 0
	edits[0].Values["deadline"] = "2031-01-01T00:00:00Z"
	edits[0].Values["outcome"] = "Approved"
	for _, preview := range []bool{true, false} {
		page, err := r.TaskPlan(ctx, p, edits, preview)
		if err != nil || len(page.Items) != 1 || page.Items[0].Values["status"] != "completed" || page.Items[0].Values["outcome"] != "Approved" || page.Items[0].Values["stageId"] != dst.ID {
			t.Fatal(page, err)
		}
	}
	reopen := records.Change{Version: 2, Values: values{"stageId": src.ID, "reminderMinutes": nil, "deadline": nil}}
	if _, err := r.Update(ctx, p, "Task", task.ID, reopen); err != nil {
		t.Fatal(err)
	}
	_, err = r.Update(ctx, p, "Task", task.ID, records.Change{Version: 3, Values: values{"stageId": dst.ID}})
	if issues := records.ValidationIssues(err); len(issues) < 2 || issues[0].Field != "reminderMinutes" || issues[1].Field != "deadline" {
		t.Fatal("return skipped task requirements", issues, err)
	}
}

func TestKanbanRequiredAccess(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, pipelineFiles(requiredColumns))
	type values = map[string]any
	actor := discussionMember(t, r, admin, "payment@example.org")
	role := fCreate(t, r, admin, "Role", values{"name": "Invoice", "key": "invoice", "users": []any{values{"id": actor.SubjectID}}})
	grant := func(read, update []string) {
		t.Helper()
		if err := r.publishACL(ctx, admin, "Deal", records.ObjectACL{Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all", Fields: read},
			{RoleID: role.ID, Action: "update", Scope: "all", Fields: update},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	visible := []string{"name", "status", "balance"}
	limited := []string{"name", "status"}
	row := fCreate(t, r, admin, "Deal", values{"name": "Payment", "status": "new"})
	node := records.Node{Object: "Deal", ID: row.ID, Version: 1, Values: values{"status": "paid"}}
	for _, fields := range [][]string{limited, visible} {
		grant(fields, limited)
		if _, err := r.ValidateEdits(ctx, actor, node, nil, nil); !errors.Is(err, records.ErrForbidden) || len(records.ValidationIssues(err)) != 0 {
			t.Fatal("disclosed unavailable field", err)
		}
	}
	grant(visible, visible)
	node.Values["balance"] = 0
	if _, err := r.ValidateEdits(ctx, actor, node, nil, nil); err != nil {
		t.Fatal(err)
	}
	grant(visible, limited)
	if _, err := r.Update(ctx, actor, "Deal", row.ID, records.Change{Version: 1, Values: node.Values}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("revoked after preview", err)
	}
	if current, err := r.Get(ctx, admin, "Deal", row.ID); err != nil || current.Version != 1 || current.Values["status"] != "new" || current.Values["balance"] != nil {
		t.Fatal(current, err)
	}
}

func TestKanbanPartialDraft(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(strings.Replace(requiredColumns, `"required":["balance"]`, `"required":["balance","amount"]`, 1)))
	type values = map[string]any
	ref := records.Ref{Object: "Deal", ID: records.NewID()}
	node := records.Node{Object: ref.Object, ID: ref.ID, Values: values{"name": "New", "status": "paid"}}
	if issues, err := r.PreviewDraft(ctx, p, node, nil, map[records.Ref]values{ref: node.Values}); err != nil || len(issues) != 0 {
		t.Fatal("unvisited column fields", issues, err)
	}
	node.Values["amount"] = nil
	if issues, err := r.PreviewDraft(ctx, p, node, nil, map[records.Ref]values{ref: {"amount": nil}}); err != nil || len(issues) != 1 || issues[0].Field != "amount" {
		t.Fatal("explicit clear must fail", issues, err)
	}
	if _, err := r.ValidateEdits(ctx, p, node, nil, nil); len(records.ValidationIssues(err)) != 2 {
		t.Fatal("final validation must still require both fields", err)
	}
}

func TestKanbanAssigneeCandidates(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Task.json": {Data: []byte(`{"settings":{"kanbanColumns":[{"field":"status","key":"open","required":["assignee"]}]}}`)},
	})
	list := fCreate(t, r, p, "TaskList", map[string]any{"name": "Team"})
	source := &records.QuerySource{Object: "Task", ID: records.NewID(), DraftRevision: 1, TaskPlacement: map[string]any{"listId": list.ID}}
	source.Draft = &records.DraftView{ID: source.ID, Values: map[string]any{"name": "Entry"}, Revision: 1}
	page, err := r.Query(ctx, p, "User", records.Query{CandidateField: "assignee", Source: source, ID: p.SubjectID})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != p.SubjectID {
		t.Fatal("required assignee must remain selectable", page, err)
	}
}

func TestKanbanTargetFieldAccess(t *testing.T) {
	ctx := t.Context()
	spec := strings.Replace(requiredColumns, `"balance":{"type":"integer"}`, `"balance":{"type":"integer","settings":{"rules":{
		"visible":[{"field":"status","op":"eq","value":"new"}],"editable":[{"field":"status","op":"eq","value":"new"}]}}}`, 1)
	r, _, p := recordFixture(t, pipelineFiles(spec))
	row := fCreate(t, r, p, "Deal", map[string]any{"name": "Order", "status": "new"})
	states, err := r.DraftRuleStates(ctx, p, records.Node{Object: "Deal", ID: row.ID, Version: row.Version, Values: map[string]any{"status": "new"}}, nil)
	visible := states["balance"].Visible
	if err != nil || visible == nil || *visible {
		t.Fatal("field must start hidden", states, err)
	}
	node := records.Node{Object: "Deal", ID: row.ID, Version: row.Version, Values: map[string]any{"status": "paid"}}
	_, err = r.ValidateEdits(ctx, p, node, nil, nil)
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Field != "balance" || issues[0].Params["canSupply"] != true {
		t.Fatal("missing target-state input hint", issues, err)
	}
	node.Values["balance"] = 0
	if _, err := r.Update(ctx, p, "Deal", row.ID, records.Change{Version: row.Version, Values: node.Values}); err != nil {
		t.Fatal("target field", err)
	}
}
