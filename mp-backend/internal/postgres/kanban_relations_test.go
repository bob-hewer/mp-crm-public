package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/iam"
)

func TestKanbanSubtaskAcrossBoards(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type values = map[string]any
	add := func(object string, fields values) records.Row {
		t.Helper()
		return fCreate(t, r, p, object, fields)
	}
	model, err := r.RecordSchema(ctx, p, "Task")
	if err != nil {
		t.Fatal(err)
	}
	for key, target := range map[string]string{"parentTask": "Task", "subtasks": "Task", "board": "TaskBoard", "stage": "TaskStage"} {
		field := model.Fields[key]
		if !slices.Contains(field.Targets, target) || !slices.ContainsFunc(field.Attributes, func(a records.AttributeDescription) bool { return slices.Contains(a.Operators, "has") }) {
			t.Fatal("missing editor membership field", key, field)
		}
	}
	list := add("TaskList", values{"name": "Publishing"})
	editor := add("TaskBoard", values{"name": "Editorial", "listId": list.ID})
	print := add("TaskBoard", values{"name": "Production", "listId": list.ID})
	review := add("TaskStage", values{"name": "Proof", "boardId": print.ID})
	rules := &records.ColumnRules{Entry: json.RawMessage(`[{"op":"not","args":[{"field":"subtasks","op":"exists","args":[{"op":"and","args":[
		{"field":"board","op":"has","value":"` + print.ID + `"},
		{"field":"stage","op":"has","value":"` + review.ID + `"},
		{"field":"priority","op":"eq","value":"high"}
	]}]}]}]`)}
	publish, err := r.Create(ctx, p, "TaskStage", records.Change{Values: values{"name": "Publish", "boardId": editor.ID}, ColumnRules: rules})
	if err != nil {
		t.Fatal("save a single subtask predicate", err)
	}
	parent := add("Task", values{"name": "Book", "listId": list.ID, "boardId": editor.ID})
	edit := tasks.Edit{ID: parent.ID, Version: parent.Version, Values: values{"stageId": publish.ID, "position": 42}}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, true); err != nil {
		t.Fatal("no subtasks", err)
	}
	add("Task", values{"name": "Layout", "parentTaskId": parent.ID, "listId": list.ID, "boardId": editor.ID})
	add("Task", values{"name": "Proofread", "parentTaskId": parent.ID, "listId": list.ID, "boardId": print.ID, "stageId": review.ID})
	cover := add("Task", values{"name": "Cover", "parentTaskId": parent.ID, "listId": list.ID, "boardId": print.ID, "priority": "high"})
	before, err := r.Get(ctx, p, "Task", parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	edit.Version = before.Version
	// The editor and production columns are on different boards. Each
	// operand matches a child, but no child can match the pair.
	split, err := r.Create(ctx, p, "TaskStage", records.Change{
		Values: values{"name": "Check boards", "boardId": editor.ID},
		ColumnRules: &records.ColumnRules{Entry: json.RawMessage(`[{"field":"subtasks","op":"exists","args":[{"op":"and","args":[
            {"field":"board","op":"has","value":"` + editor.ID + `"},
            {"field":"stage","op":"has","value":"` + review.ID + `"}
        ]}]}]`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = r.Update(ctx, p, "Task", parent.ID, records.Change{Version: before.Version, Values: values{"stageId": split.ID}})
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "kanban_entry" {
		t.Fatal("combined the board and column of different subtasks", issues, err)
	}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, true); err != nil {
		t.Fatal("the priority and column must belong to one subtask", err)
	}
	cover, err = r.Update(ctx, p, "Task", cover.ID, records.Change{Version: cover.Version, Values: values{"stageId": review.ID}})
	if err != nil {
		t.Fatal(err)
	}
	for _, preview := range []bool{false, true} {
		_, err = r.TaskPlan(ctx, p, []tasks.Edit{edit}, preview)
		if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "kanban_entry" {
			t.Fatal("a subtask moved between preview and commit", preview, issues, err)
		}
	}
	after, err := r.Get(ctx, p, "Task", parent.ID)
	if err != nil || after.Version != before.Version || after.Values["position"] != before.Values["position"] || after.Values["stageId"] != before.Values["stageId"] {
		t.Fatal("the refused move changed the parent", after, err)
	}
	if _, err = r.Update(ctx, p, "Task", cover.ID, records.Change{Version: cover.Version, Values: values{"status": "completed"}}); err != nil {
		t.Fatal(err)
	}
	if _, err = r.TaskPlan(ctx, p, []tasks.Edit{edit}, false); err != nil {
		t.Fatal("no remaining match", err)
	}
}

func TestKanbanParentEffectiveColumn(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type values = map[string]any
	add := func(object string, fields values) records.Row {
		t.Helper()
		return fCreate(t, r, p, object, fields)
	}
	list := add("TaskList", values{"name": "Campaign"})
	release := add("TaskBoard", values{"name": "Release", "listId": list.ID})
	art := add("TaskBoard", values{"name": "Art", "listId": list.ID})
	columns, err := r.Query(ctx, p, "TaskStage", records.Query{Fields: []string{"name"}, Filter: json.RawMessage(`{"field":"board","op":"has","value":"` + release.ID + `"}`), Sort: []records.QuerySort{{Field: "position"}}, Limit: 10})
	if err != nil || len(columns.Items) != 4 {
		t.Fatal(columns, err)
	}
	first, second := columns.Items[0].ID, columns.Items[1].ID
	rules := &records.ColumnRules{Entry: json.RawMessage(`[{"field":"parentTask","op":"exists","args":[{"op":"and","args":[
        {"field":"board","op":"has","value":"` + release.ID + `"},
        {"field":"stage","op":"has","value":"` + first + `"},
        {"field":"status","op":"eq","value":"in_progress"}
    ]}]}]`)}
	gate, err := r.Create(ctx, p, "TaskStage", records.Change{Values: values{"name": "Draw", "boardId": art.ID}, ColumnRules: rules})
	if err != nil {
		t.Fatal("parent condition", err)
	}
	parent := add("Task", values{"name": "Release", "listId": list.ID, "boardId": release.ID, "stageId": second})
	child := add("Task", values{"name": "Illustrate", "listId": list.ID, "boardId": art.ID, "parentTaskId": parent.ID})
	parent, err = r.Get(ctx, p, "Task", parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	start := records.Node{Object: "Task", ID: parent.ID, Version: parent.Version, Values: values{"status": "in_progress"}}
	draw := records.Node{Object: "Task", ID: child.ID, Version: child.Version, Values: values{"stageId": gate.ID}}
	if _, err := r.ValidateEdits(ctx, p, draw, nil, nil); len(records.ValidationIssues(err)) != 1 || records.ValidationIssues(err)[0].Code != "kanban_entry" {
		t.Fatal("the parent is not in progress", err)
	}
	if _, err := r.ValidateEdits(ctx, p, draw, []records.Node{start}, nil); err != nil {
		t.Fatal("use the proposed parent and its first matching column in the card preview", err)
	}
	parent, err = r.Update(ctx, p, "Task", start.ID, records.Change{Version: start.Version, Values: start.Values})
	if err != nil || parent.Values["stageId"] != nil {
		t.Fatal("status change should clear the explicit column", parent, err)
	}
	edit := tasks.Edit{ID: draw.ID, Version: draw.Version, Values: draw.Values}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, true); err != nil {
		t.Fatal("displayed column of parent", err)
	}
	parent, err = r.Update(ctx, p, "Task", parent.ID, records.Change{Version: parent.Version, Values: values{"stageId": second}})
	if err != nil || parent.Values["status"] != "in_progress" {
		t.Fatal("second open column", err)
	}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit}, false); len(records.ValidationIssues(err)) != 1 || records.ValidationIssues(err)[0].Code != "kanban_entry" {
		t.Fatal("a different column with the same outcome cannot pass", err)
	}
	if _, err := r.TaskPlan(ctx, p, []tasks.Edit{edit, {ID: parent.ID, Version: parent.Version, Values: values{"stageId": first}}}, false); err != nil {
		t.Fatal("atomic return to the first column", err)
	}
}

func TestKanbanRelatedTaskAccess(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	r := repo.RecordRepository
	type values = map[string]any
	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, r, admin, "Role", values{"name": "Editor", "key": "editor", "users": []any{values{"id": api.SubjectID}}})
	grant := relationGrants(t, repo, admin, role.ID)
	grant("TaskBoard", "read", "relate")
	grant("TaskStage", "read", "relate")
	grant("Task", "read", "update", "create", "relate")
	board := fCreate(t, r, admin, "TaskBoard", values{"name": "Posters"})
	start := fCreate(t, r, admin, "TaskStage", values{"name": "Start", "boardId": board.ID})
	gate := fCreate(t, r, admin, "TaskStage", values{"name": "Print", "boardId": board.ID})
	path := "/records/TaskStage/" + gate.ID
	route, _ := recordhttp.Match(path)
	h := &recordhttp.Handler{Repository: r, Snapshot: r.snapshot}
	body := `{"version":1,"values":{},"columnRules":{"entry":[{"op":"not","args":[{"field":"subtasks","op":"exists","args":[{"field":"priority","op":"eq","value":"high"}]}]}]}}`
	req := httptest.NewRequestWithContext(ctx, "PATCH", path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if _, err := h.Execute(httptest.NewRecorder(), req, admin, route); err != nil {
		t.Fatal(err)
	}
	if saved, err := r.Get(ctx, admin, "TaskStage", gate.ID); err != nil || saved.ColumnRules == nil || !strings.Contains(string(saved.ColumnRules.Entry), "subtasks") {
		t.Fatal("reopen the predicate", saved, err)
	}
	parent := fCreate(t, r, api, "Task", values{"name": "Layout", "boardId": board.ID, "stageId": start.ID})
	fCreate(t, r, api, "Task", values{"name": "Proof", "parentTaskId": parent.ID})
	secret := fCreate(t, r, admin, "Task", values{"name": "Hidden draft", "parentTaskId": parent.ID, "priority": "high"})
	parent, err = r.Get(ctx, admin, "Task", parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	edit := tasks.Edit{ID: parent.ID, Version: parent.Version, Values: values{"stageId": gate.ID}}
	router := v1.NewRecordRouter(accounts, h)
	write := func(want int) string {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, "PATCH", "/records/Task/"+parent.ID, strings.NewReader(fmt.Sprintf(`{"version":%d,"values":{"stageId":%q}}`, parent.Version, gate.ID)))
		req.Header.Set("Authorization", "Bearer "+key.Token)
		req.Header.Set("Content-Type", "application/json")
		reply := httptest.NewRecorder()
		router.ServeHTTP(reply, req)
		if reply.Code != want {
			t.Fatal(want, reply.Code, reply.Body)
		}
		return reply.Body.String()
	}
	acl := records.ObjectACL{OwnerField: "createdBy", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "own"},
		{RoleID: role.ID, Action: "update", Scope: "own"},
		{RoleID: role.ID, Action: "relate", Scope: "own"},
	}}
	for _, hidden := range []string{"", "parentTask", "priority", "subtasks"} {
		if hidden != "" {
			acl.Grants[0].Scope = "all"
			acl.Grants[0].FieldAccess = map[string]metadata.AccessLevel{hidden: metadata.AccessNone}
		}
		if err := repo.publishACL(ctx, admin, "Task", acl); err != nil {
			t.Fatal(err)
		}
		if page, err := r.TaskPlan(ctx, api, []tasks.Edit{edit}, true); !errors.Is(err, records.ErrForbidden) || len(records.ValidationIssues(err)) != 0 || len(page.Items) != 0 {
			t.Fatal("private input exposed through preview", hidden, page, err)
		}
		reply := write(403)
		for _, s := range []string{secret.ID, "Hidden draft", "subtasks", "priority", "kanban_entry"} {
			if strings.Contains(reply, s) {
				t.Fatal("private input exposed through API", hidden, reply)
			}
		}
	}
	grant("Task", "read", "update", "relate")
	if body := write(400); !strings.Contains(body, "kanban_entry") || strings.Contains(body, secret.ID) || strings.Contains(body, "Hidden draft") {
		t.Fatal("a reader sees only the reason for the refusal", body)
	}
	if _, err := r.Update(ctx, admin, "Task", secret.ID, records.Change{Version: secret.Version, Values: values{"priority": "normal"}}); err != nil {
		t.Fatal(err)
	}
	write(200)
}
