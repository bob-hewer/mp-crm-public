package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	wf "mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestWorkflowActionDelegation(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{}`)},
		"acl/admin/actions.json":       {Data: []byte(`{"general":{"read":{},"create":{},"update":{}}}`)},
	})
	editor := discussionMember(t, r, admin, "actions@example.com")
	general, err := r.Get(ctx, admin, "Role", metadata.GeneralRoleID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.ChangeLink(ctx, admin, "Role", general.ID, "users", records.Ref{Object: "User", ID: editor.SubjectID}, true, general.Version); err != nil {
		t.Fatal(err)
	}
	basic := wf.Draft{Definition: wf.Definition{Object: "Note", Label: "Manual", Scope: "object", Placements: []string{"button"}, Nodes: map[string]wf.Node{}}}
	saved, err := r.SaveWorkflow(ctx, editor, "manual", basic)
	if err != nil || saved.Revision != 1 {
		t.Fatal(err, saved)
	}
	automatic := basic
	automatic.Definition.Trigger.Events = []string{"create"}
	if _, err := r.SaveWorkflow(ctx, editor, "automatic", automatic); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := r.SaveWorkflow(ctx, admin, "automatic", automatic); err != nil {
		t.Fatal(err)
	}
	if _, err := r.WorkflowDraft(ctx, editor, "automatic"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	draft := saved
	draft.Definition.Nodes = map[string]wf.Node{"finish": {Kind: "end"}}
	draft.Definition.Start = "finish"
	if _, err := r.SaveWorkflow(ctx, editor, "manual", draft); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := r.SaveWorkflow(ctx, admin, "manual", draft); err != nil {
		t.Fatal(err)
	}
	page, err := r.WorkflowDrafts(ctx, editor, "", 1)
	if err != nil || len(page.Items) != 1 || page.Items[0].Key != "manual" || page.NextCursor != "" {
		t.Fatal(err, page)
	}
	delegated, err := r.WorkflowDraft(ctx, editor, "manual")
	if err != nil || delegated.Definition.Start != "" || len(delegated.Definition.Nodes) != 0 {
		t.Fatal(err, delegated)
	}
	delegated.Definition.Label = "Changed"
	delegated, err = r.SaveWorkflow(ctx, editor, "manual", delegated)
	if err != nil || len(delegated.Definition.Nodes) != 0 {
		t.Fatal(err, delegated)
	}
	complete, err := r.WorkflowDraft(ctx, admin, "manual")
	if err != nil || complete.Definition.Label != "Changed" || complete.Definition.Start != "finish" || len(complete.Definition.Nodes) != 1 {
		t.Fatal(err, complete)
	}
	if _, err := r.PublishWorkflow(ctx, editor, "manual", delegated.Revision, true); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := r.PublishWorkflow(ctx, admin, "manual", delegated.Revision, true); err != nil {
		t.Fatal(err)
	}
	// Editing the button of a copied process must not complete its webhook.
	copyDraft := basic
	copyDraft.Definition.Start = "finish"
	copyDraft.Definition.Nodes = draft.Definition.Nodes
	copyDraft.Definition.DraftTrigger = "webhook"
	if _, err := r.SaveWorkflow(ctx, admin, "copy", copyDraft); err != nil {
		t.Fatal(err)
	}
	button, err := r.WorkflowDraft(ctx, editor, "copy")
	if err != nil {
		t.Fatal(err)
	}
	button.Definition.Button.Label = "Start copy"
	if _, err := r.SaveWorkflow(ctx, editor, "copy", button); err != nil {
		t.Fatal(err)
	}
	copyGraph, err := r.WorkflowDraft(ctx, admin, "copy")
	if err != nil || copyGraph.Definition.DraftTrigger != "webhook" || copyGraph.Definition.Button.Label != "Start copy" {
		t.Fatal(err, copyGraph)
	}
}

func TestWorkflowTaskTemplateHonorsAssigneeProjection(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json":        {Data: []byte(`{}`)},
		"definition/objects/PrivateMemo.json": {Data: []byte(`{}`)},
	})
	queue, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, p, queue}
	reviewer := discussionMember(t, r, p, "assignment@example.com")
	role := fCreate(t, r, p, "Role", map[string]any{"name": "Reviewer", "key": "reviewer", "users": []any{map[string]any{"id": reviewer.SubjectID}}})
	grant := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"}
	if err := r.publishACL(ctx, p, "Note", records.ObjectACL{Grants: []records.RoleGrant{grant}}); err != nil {
		t.Fatal(err)
	}
	grant.FieldAccess = map[string]metadata.AccessLevel{"list": metadata.AccessNone}
	if err := r.publishACL(ctx, p, "Task", records.ObjectACL{Grants: []records.RoleGrant{grant, {RoleID: role.ID, Action: "delete", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	note := fCreate(t, r, p, "Note", map[string]any{"name": "Visible"})
	memo := fCreate(t, r, p, "PrivateMemo", map[string]any{"name": "Restricted"})
	if _, err := f.Get(ctx, reviewer, "PrivateMemo", memo.ID); err == nil {
		t.Fatal("reader unexpectedly sees the private note")
	}
	f.publish("assign", fmt.Sprintf(`{"label":"Assign","object":"Note","scope":"record","placements":["button"],"start":"note","nodes":{
	"note":{"kind":"read","object":"Note","id":{"ref":"context.id"},"fields":["name"],"next":"memo"},
	"memo":{"kind":"read","object":"PrivateMemo","id":{"literal":%q},"fields":["name"],"next":"ask"},
	"ask":{"kind":"approval","assignee":{"literal":%q},"task":{"template":true,"title":"Review {{note.name}}","description":"Details {{memo.name}}","fields":{"description":{"literal":{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"From {note.name}, {memo.name}"}]}]}}}}},"next":"done","else":"done"},
	"done":{"kind":"end"}}}`, memo.ID, reviewer.SubjectID))
	run, err := f.StartWorkflow(ctx, p, "assign", "run", wf.Input{ID: note.ID}, "request")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if task := f.run(run.ID).Task; task.Template || task.Title != "Review Visible" || task.Description != "Details Restricted" {
		t.Fatal("initiator", task)
	}
	inbox, err := f.WorkflowInbox(ctx, reviewer)
	if err != nil || len(inbox) != 1 || inbox[0].Task.Template || inbox[0].Task.Title != "Review Visible" || inbox[0].Task.Description != "Details …" {
		t.Fatal("assignee", inbox, err)
	}
	if detail, err := f.WorkflowRun(ctx, reviewer, run.ID); err != nil || detail.Task != inbox[0].Task {
		t.Fatal("detail projection", detail, err)
	}
	fCreate(t, r, p, "Task", map[string]any{"name": "Ordinary"})
	page, err := f.TaskWorkspace(ctx, reviewer, tasks.Query{Scope: "inbox", Fields: []string{"name"}, IncludeTotal: true})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != inbox[0].TaskID || page.Total == nil || *page.Total != 1 {
		t.Fatal("only the workflow assignment belongs in Inbox when the list field is hidden", page, err)
	}
	row, err := f.Get(ctx, reviewer, "Task", inbox[0].TaskID)
	description, _ := json.Marshal(row.Values["description"])
	if err != nil || row.WorkflowTask == nil || row.WorkflowTask.CanCancel || row.Values["name"] != "Review Visible" || !strings.Contains(string(description), "From Visible, …") {
		t.Fatal("ordinary card", row, err)
	}
	if err = f.CancelWorkflowTask(ctx, reviewer, row.ID, row.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("an assignee with task deletion rights cancelled the run", err)
	}
	if err = f.RespondWorkflow(ctx, reviewer, run.ID, "answer", wf.Answer{Node: "ask", WaitRevision: inbox[0].WaitRevision, Values: map[string]any{"approved": true}}); err != nil {
		t.Fatal("reviewer with no task update grant", err)
	}
}

func TestWorkflowHistoryFollowsCurrentReadAccess(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, p, q}
	actor := discussionMember(t, r, p, "reviewer@example.com")
	other := discussionMember(t, r, p, "other@example.com")
	role := fCreate(t, r, p, "Role", map[string]any{"name": "Reviewer", "key": "reviewer", "users": []any{map[string]any{"id": actor.SubjectID}, map[string]any{"id": other.SubjectID}}})
	row := fCreate(t, r, p, "Note", map[string]any{"name": "Original note"})
	draft := f.publish("review", `{"label":"Review","object":"Note","scope":"record","placements":["button"],"button":{"label":"Check","icon":"check","variant":"solid","position":-2},"trigger":{"pipeline":true},"start":"confirm","nodes":{
	"confirm":{"kind":"approval","label":"Review signature","assignee":{"ref":"context.actor"},"task":{"title":"Sign","description":"Review the note","approve":"Accept","reject":"Return"},"next":"done","else":"done"},
	"done":{"kind":"end"}}}`)
	draft.Definition.Button.Label = "Draft only"
	draft.Definition.Label = "Draft"
	updated := draft.Definition.Nodes["confirm"]
	updated.Label = "Unpublished approval"
	draft.Definition.Nodes["confirm"] = updated
	draft.Definition.Object = "Task"
	draft.Definition.Trigger.Pipeline = false
	if _, err := f.SaveWorkflow(ctx, p, "review", draft); err != nil {
		t.Fatal(err)
	}
	drafts, err := f.WorkflowDrafts(ctx, p, "", 10)
	if err != nil || len(drafts.Items) != 1 {
		t.Fatal(drafts, err)
	}
	if d := drafts.Items[0]; !d.Pipeline || d.PublishedLabel != "Review" || d.PublishedObject != "Note" || d.Label != "Draft" || d.Object != "Task" ||
		d.Scope != "record" || d.PublishedScope != "record" || len(d.Placements) != 1 || d.Placements[0] != "button" || d.Button.Label != "Draft only" {
		t.Fatal("draft changes leaked into active pipeline selection", d)
	}
	if _, err := f.WorkflowDrafts(ctx, actor, "", 10); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("ordinary account listed drafts", err)
	}
	grant := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"}
	if err := r.publishACL(ctx, p, "Note", records.ObjectACL{Grants: []records.RoleGrant{grant}}); err != nil {
		t.Fatal(err)
	}
	receipt, err := f.StartWorkflow(ctx, actor, "review", "run", wf.Input{ID: row.ID}, "review")
	if err != nil {
		t.Fatal(err)
	}
	actions, err := f.WorkflowActions(ctx, actor)
	if err != nil || len(actions) != 1 || actions[0].Button.Label != "Check" || actions[0].Button.Position != -2 || actions[0].Button.Icon != "check" {
		t.Fatal(actions, err)
	}
	f.drain()
	inbox, err := f.WorkflowInbox(ctx, actor)
	if err != nil || len(inbox) != 1 || !inbox[0].Approval || inbox[0].Task.Title != "Sign" || inbox[0].Task.Approve != "Accept" || inbox[0].Task.Reject != "Return" {
		t.Fatal(inbox, err)
	}
	if item := inbox[0]; item.ProcessLabel != "Review" || item.NodeLabel != "Review signature" || item.NodeKind != "approval" || item.RecordLabel != "Original note" {
		t.Fatal("inbox must use the published captions and a readable record title", item)
	}
	if run, err := f.WorkflowRun(ctx, actor, receipt.ID); err != nil || !run.CanControl || !run.Approval || run.Task != inbox[0].Task || run.Task.Description != "Review the note" {
		t.Fatal(run, err)
	} else if run.ProcessLabel != "Review" || run.NodeLabel != "Review signature" || run.RecordLabel != "Original note" ||
		len(run.History) == 0 || run.History[0].NodeLabel != "Review signature" || run.History[0].NodeKind != "approval" {
		t.Fatal("run must use its pinned node labels", run)
	}
	page, err := f.WorkflowRuns(ctx, p, "review", "", 10)
	if err != nil || len(page.Items) != 1 || page.Items[0].ActorLabel == "" || page.Items[0].ID != receipt.ID {
		t.Fatal("administrator history", page, err)
	}
	if run, err := f.WorkflowRun(ctx, p, receipt.ID); err != nil || run.ActorLabel != page.Items[0].ActorLabel ||
		run.NodeLabel != "Review signature" || run.RecordLabel != "Original note" || len(run.History) == 0 ||
		run.Assignee != "" || run.Form != nil || run.Task != (wf.Task{}) || run.Approval || run.CanControl || run.Result != nil {
		t.Fatal("administrator must only see the public progress of someone else's run", run, err)
	}
	for _, action := range []string{"cancel", "retry", "answer"} {
		if err := f.RespondWorkflow(ctx, p, receipt.ID, action, wf.Answer{}); !errors.Is(err, records.ErrNotFound) {
			t.Fatal("administrator controlled another user's run", action, err)
		}
	}
	if _, err := f.WorkflowRun(ctx, other, receipt.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("a reader could open another user's run", err)
	}
	if page, err := f.WorkflowRuns(ctx, other, "review", "", 10); err != nil || len(page.Items) != 0 {
		t.Fatal("another account's run was listed", page, err)
	}
	if page, err := f.WorkflowRuns(ctx, actor, "review", "", 10); err != nil || len(page.Items) != 1 || page.Items[0].ID != receipt.ID {
		t.Fatal(page, err)
	} else if item := page.Items[0]; item.NodeKind != "approval" || item.ProcessLabel != "Review" || item.NodeLabel != "Review signature" {
		t.Fatal("history list must use pinned labels", item)
	}
	next, err := f.StartWorkflow(ctx, actor, "review", "run", wf.Input{ID: row.ID}, "followup")
	if err != nil {
		t.Fatal(err)
	}
	if page, err := f.WorkflowRuns(ctx, actor, "", "", 1); err != nil || len(page.Items) != 1 || page.Items[0].Process != "review" || page.NextCursor != next.ID {
		t.Fatal(page, err)
	}
	if page, err := f.WorkflowRuns(ctx, actor, "", next.ID, 1); err != nil || len(page.Items) != 1 || page.Items[0].ID != receipt.ID || page.NextCursor != "" {
		t.Fatal(page, err)
	}
	if page, err := f.WorkflowRuns(ctx, p, "review", next.ID, 1); err != nil || len(page.Items) != 1 || page.Items[0].ID != receipt.ID || page.NextCursor != "" {
		t.Fatal("administrator cursor", page, err)
	}
	grant.Fields = []string{}
	if err := r.publishACL(ctx, p, "Note", records.ObjectACL{Grants: []records.RoleGrant{grant}}); err != nil {
		t.Fatal(err)
	}
	if hidden, err := f.WorkflowRun(ctx, actor, receipt.ID); err != nil || hidden.RecordLabel != "" || hidden.ProcessLabel != "Review" {
		t.Fatal("run leaked a hidden title", hidden, err)
	}
	if hidden, err := f.WorkflowInbox(ctx, actor); err != nil || len(hidden) != 1 || hidden[0].RecordLabel != "" {
		t.Fatal("inbox leaked a hidden title", hidden, err)
	}
	f.publish("echo", `{"label":"Echo","object":"Note","scope":"object","placements":["button"],"parameters":{"note":{"kind":"text","required":true}},"start":"done","nodes":{
	"done":{"kind":"end","result":{"ref":"input.note"}}}}`)
	echo, err := f.StartWorkflow(ctx, actor, "echo", "run", wf.Input{Values: map[string]any{"note": "Private text"}}, "echo")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run, err := f.WorkflowRun(ctx, actor, echo.ID); err != nil || run.Result != "Private text" {
		t.Fatal("initiator lost the returned value", run, err)
	}
	if run, err := f.WorkflowRun(ctx, p, echo.ID); err != nil || run.Status != "completed" || run.Result != nil {
		t.Fatal("administrator saw private output", run, err)
	}
	if err := r.publishACL(ctx, p, "Note", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	if page, err := f.WorkflowRuns(ctx, actor, "review", "", 10); err != nil || len(page.Items) != 0 {
		t.Fatal("revoked object still visible", page, err)
	}
}

func TestWorkflowWebhookApprovalChecksOriginalIntegration(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"}}}`)}})
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, p, q}
	accounts := r.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "Orders", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, r, p, "Role", map[string]any{"name": "Initiator", "key": "initiator", "users": []any{map[string]any{"id": key.UserID}}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}
	publish := func(grants []records.RoleGrant) {
		t.Helper()
		if err := r.publishACL(ctx, p, "Note", records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	publish(grants)
	row := fCreate(t, r, p, "Note", map[string]any{"name": "Pending"})
	f.publish("order", fmt.Sprintf(`{"label":"Approve order","object":"Note","scope":"record","trigger":{"webhookKey":%q},
 "start":"confirm","nodes":{
  "confirm":{"kind":"approval","assignee":{"literal":%q},"next":"write","else":"end"},
  "write":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"context.id"},"version":{"ref":"context.version"},"values":{"name":{"literal":"Confirmed"}}}],"next":"end"},
  "end":{"kind":"end"}}}`, key.ID, p.SubjectID))
	input := wf.Input{ID: row.ID}
	if _, err := f.StartWorkflow(ctx, p, "order", "webhook", input, "hook"); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("browser reached webhook", err)
	}
	receipt, err := f.StartWorkflow(ctx, api, "order", "webhook", input, "hook")
	if err != nil {
		t.Fatal(err)
	}
	if page, err := f.WorkflowRuns(ctx, p, "order", "", 10); err != nil || len(page.Items) != 1 || page.Items[0].ActorLabel != "Orders" {
		t.Fatal("administrator must see the integration's display name", page, err)
	}
	if run, err := f.WorkflowRun(ctx, p, receipt.ID); err != nil || run.CanControl || run.ActorLabel != "Orders" {
		t.Fatal("administrator must not control an integration run", run, err)
	}
	if _, err := f.WorkflowRuns(ctx, api, "", "", 10); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("integration reached browser history", err)
	}
	rotated, err := accounts.RotateRecordKey(ctx, p, key.ID)
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	inbox, err := f.WorkflowInbox(ctx, p)
	if err != nil || len(inbox) != 1 || !inbox[0].Approval || inbox[0].ID != receipt.ID || inbox[0].Object != "Note" || inbox[0].RecordID != row.ID || !inbox[0].Form["approved"].Required {
		t.Fatal(inbox, err)
	}
	if err := r.RespondWorkflow(ctx, p, receipt.ID, "cancel", wf.Answer{}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("an assigned approver cannot cancel another principal's run", err)
	}
	answer := wf.Answer{Node: "confirm", Values: map[string]any{"approved": true}}
	publish(grants[:1])
	live, err := accounts.AuthenticateKey(ctx, rotated.Token)
	if err != nil {
		t.Fatal(err)
	}
	if run, err := f.WorkflowRun(ctx, live, receipt.ID); err != nil || run.Approval || !run.Form["approved"].Required ||
		run.ProcessLabel != "" || run.ActorLabel != "" || run.CanControl || run.RecordLabel != "" || run.NodeKind != "" || run.NodeLabel != "" ||
		len(run.History) == 0 || run.History[0].NodeKind != "" || run.History[0].NodeLabel != "" {
		t.Fatal("unexpected integration approval projection", run, err)
	}
	if _, err := f.StartWorkflow(ctx, live, "order", "webhook", input, "hook"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("receipt after loss of write permission", err)
	}
	if err := r.RespondWorkflow(ctx, p, receipt.ID, "answer", answer); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("approver became executor", err)
	}
	publish(grants)
	if err := accounts.RevokeRecordKey(ctx, p, key.ID); err != nil {
		t.Fatal(err)
	}
	if err := r.RespondWorkflow(ctx, p, receipt.ID, "answer", answer); !errors.Is(err, access.ErrInvalidCredential) {
		t.Fatal("revoked actor resumed", err)
	}
	if got := f.rows(); len(got) != 1 || got[0].Version != 1 {
		t.Fatal(got)
	}
}

func TestWorkflowInboxOpensOnlyTheCurrentAssigneesRequestWithoutTaskAccess(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	queue, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, admin, queue}
	reader := discussionMember(t, r, admin, "reviewer@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Reviewer", "key": "reviewer", "users": []any{map[string]any{"id": reader.SubjectID}}})
	grant := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"}
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{grant}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.TaskWorkspace(ctx, reader, tasks.Query{Scope: "inbox"}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("expected no access to the task list", err)
	}
	f.publish("request", fmt.Sprintf(`{"label":"Details","object":"Note","scope":"object","placements":["button"],"start":"ask","nodes":{
		"ask":{"kind":"form","assignee":{"literal":%q},"form":{"title":{"kind":"text","required":true}},"next":"end"},
		"end":{"kind":"end"}}}`, reader.SubjectID))
	start := func(key string) string {
		t.Helper()
		run, err := f.StartWorkflow(ctx, admin, "request", "run", wf.Input{}, key)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		return run.ID
	}
	first, second := start("first"), start("second")
	open := func(user access.Principal, id string, want bool) {
		t.Helper()
		page, err := f.WorkflowAssignments(ctx, user, wf.InboxQuery{ID: id, Limit: 1})
		if err != nil || page.NextCursor != "" || !want && len(page.Items) != 0 ||
			want && (len(page.Items) != 1 || page.Items[0].ID != id || !page.Items[0].Form["title"].Required) {
			t.Fatal(id, page, err)
		}
	}
	open(reader, second, true)
	open(admin, second, false)
	if err := f.RespondWorkflow(ctx, reader, second, "answer", wf.Answer{Node: "ask", Values: map[string]any{"title": "Response"}}); err != nil {
		t.Fatal(err)
	}
	open(reader, second, false)
	open(reader, first, true)
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	open(reader, first, false)
	stale := wf.Answer{Node: "ask", Values: map[string]any{"title": "Response"}}
	if err := f.RespondWorkflow(ctx, reader, first, "answer", stale); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("accepted answer after revoking access to the workflow object", err)
	}
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{grant}}); err != nil {
		t.Fatal(err)
	}
	open(reader, first, true)
	if err := f.RespondWorkflow(ctx, admin, first, "cancel", wf.Answer{}); err != nil {
		t.Fatal(err)
	}
	open(reader, first, false)
}

func TestWorkflowNamedActionDelegation(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{}`)},
	})
	editor := discussionMember(t, r, admin, "settings@example.org")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Settings", "key": "designer", "users": []any{map[string]any{"id": editor.SubjectID}}})
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	queue, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, admin, queue}
	live := f.publish("review", `{"label":"Review","object":"Note","scope":"object","placements":["button"],"start":"done","nodes":{"done":{"kind":"end"}}}`)
	f.publish("restricted", `{"label":"Restricted","object":"Note","scope":"object","start":"add","nodes":{"add":{"kind":"command","commands":[{"op":"create","object":"Note"}]}}}`)
	incomplete := live
	incomplete.Revision = 0
	incomplete.Definition.DraftTrigger = "webhook"
	incomplete.Definition.Start = ""
	if _, err := r.SaveWorkflow(ctx, admin, "copy", incomplete); err != nil {
		t.Fatal(err)
	}
	edit := wf.ActionEdit{Process: "review", Settings: wf.ActionSettings{Label: "Check", Object: "Note", Scope: "object", Placements: []string{"button"}}}
	r.publishAdminPolicy(t, "automations", `{"designer":{"read":{},"update":{}}}`)
	if _, err := r.SaveAction(ctx, editor, "check", edit); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("graph grant created a command", err)
	}
	r.publishAdminPolicy(t, "actions", `{"designer":{"create":{}}}`)
	if _, err := r.SaveAction(ctx, editor, "check", edit); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("created a command without view", err)
	}
	if _, err := r.ManagedActions(ctx, editor, "", 1); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("creator read catalog", err)
	}
	r.publishAdminPolicy(t, "actions", `{"designer":{"read":{},"create":{}}}`)
	created, err := r.SaveAction(ctx, editor, "check", edit)
	if err != nil || created.Revision != 1 {
		t.Fatal(created, err)
	}
	if _, err := r.SaveAction(ctx, editor, "check", created.ActionEdit); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("creator updated a command", err)
	}
	if _, err := r.SaveWorkflow(ctx, admin, "check", incomplete); !errors.Is(err, records.ErrConflict) {
		t.Fatal("workflow took an action key", err)
	}
	edit.Process = "restricted"
	if _, err := r.SaveAction(ctx, admin, "blocked", edit); err != nil {
		t.Fatal(err)
	}
	if _, err := r.StartWorkflow(ctx, editor, "blocked", "run", wf.Input{}, "denied"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("settings rights bypassed execution rights", err)
	}
	r.publishAdminPolicy(t, "actions", `{"designer":{"read":{},"update":{}}}`)
	page, err := r.ManagedActions(ctx, editor, "", 1)
	if err != nil || len(page.Items) != 1 || page.NextCursor != "blocked" {
		t.Fatal(page, err)
	}
	for _, key := range []string{"copy", "review"} {
		action, err := r.ManagedAction(ctx, editor, key)
		if err != nil || action.Process != key {
			t.Fatal(action, err)
		}
		action.Settings.Label = "New caption"
		action.Settings.Placements = []string{"api"}
		if _, err := r.SaveAction(ctx, editor, key, action.ActionEdit); err != nil {
			t.Fatal(err)
		}
		if _, err := r.SaveAction(ctx, editor, key, action.ActionEdit); !errors.Is(err, records.ErrConflict) {
			t.Fatal("stale settings accepted", err)
		}
	}
	opened, err := r.ManagedAction(ctx, editor, "check")
	if err != nil {
		t.Fatal(err)
	}
	r.publishAdminPolicy(t, "actions", `{"designer":{"read":{}}}`)
	opened.Settings.Label = "Late edit"
	if _, err := r.SaveAction(ctx, editor, "check", opened.ActionEdit); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("an open editor retained the revoked update grant", err)
	}
	r.publishAdminPolicy(t, "actions", `{}`)
	if _, err := r.ManagedAction(ctx, editor, "check"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("graph grants exposed revoked settings", err)
	}
	reopened, err := r.WorkflowDraft(ctx, admin, "copy")
	if err != nil || reopened.Revision != 1 || reopened.Definition.DraftTrigger != "webhook" || reopened.Definition.Label != "Review" || reopened.Definition.Start != "" {
		t.Fatal("lost unfinished trigger", reopened, err)
	}
	buttons, err := r.WorkflowActions(ctx, editor)
	if err != nil || len(buttons) != 1 || buttons[0].Key != "check" || buttons[0].Label != "Check" {
		t.Fatal(buttons, err)
	}
	if _, err := r.StartWorkflow(ctx, editor, "review", "run", wf.Input{}, "old"); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("replaced command still launchable by button", err)
	}
	receipt, err := r.StartWorkflow(ctx, editor, "check", "run", wf.Input{}, "accepted")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	run := f.run(receipt.ID)
	if run.Status != "completed" || run.Process != "review" || run.Version != 1 {
		t.Fatal(run)
	}

	// A global launch hides the object selector. Delegation still depends on
	// read access to the object of the underlying process.
	r.publishAdminPolicy(t, "actions", `{"designer":{"read":{},"create":{},"update":{}}}`)
	global := wf.ActionEdit{Process: "review", Settings: wf.ActionSettings{Label: "Refresh", Scope: "global", Placements: []string{"button", "api"}}}
	if _, err := r.SaveAction(ctx, editor, "refresh", global); err != nil {
		t.Fatal(err)
	}
	opened, err = r.ManagedAction(ctx, editor, "refresh")
	if err != nil || opened.Settings.Scope != "global" || opened.Settings.Object != "" {
		t.Fatal(opened, err)
	}
	opened.Settings.Button.Label = "Refresh now"
	saved, err := r.SaveAction(ctx, editor, "refresh", opened.ActionEdit)
	if err != nil || saved.Revision != 2 {
		t.Fatal(saved, err)
	}
	receipt, err = r.StartWorkflow(ctx, editor, "refresh", "run", wf.Input{}, "global")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run := f.run(receipt.ID); run.Status != "completed" || run.RecordID != "" || run.Process != "review" {
		t.Fatal(run)
	}
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.ManagedAction(ctx, editor, "refresh"); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("global settings visible after losing object access", err)
	}
	if _, err := r.SaveAction(ctx, editor, "refresh", saved.ActionEdit); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("updated global command after losing object access", err)
	}
	if actions, err := r.WorkflowActions(ctx, editor); err != nil || len(actions) != 0 {
		t.Fatal("global button visible after losing object access", actions, err)
	}
	if _, err := r.StartWorkflow(ctx, editor, "refresh", "run", wf.Input{}, "revoked"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("global command ran after losing object access", err)
	}
}

func TestWorkflowAssignmentUsesReadableListEndpoint(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	queue, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, p, queue}
	reviewer := discussionMember(t, r, p, "review-list@example.com")
	role := fCreate(t, r, p, "Role", map[string]any{"name": "Reviewer", "key": "reviewer", "users": []any{map[string]any{"id": reviewer.SubjectID}}})
	grant := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"}
	for _, object := range []string{"Task", "TaskList"} {
		if err := r.publishACL(ctx, p, object, records.ObjectACL{Grants: []records.RoleGrant{grant}}); err != nil {
			t.Fatal(err)
		}
	}
	list := fCreate(t, r, p, "TaskList", map[string]any{"name": "Source list"})
	source := fCreate(t, r, p, "Task", map[string]any{"name": "Source", "listId": list.ID})
	f.publish("assign", fmt.Sprintf(`{"label":"Assign","object":"Task","scope":"record","placements":["button"],"start":"fetch","nodes":{
	"fetch":{"kind":"read","object":"Task","id":{"ref":"context.id"},"fields":["list"],"next":"ask"},
	"ask":{"kind":"approval","assignee":{"literal":%q},"task":{"fields":{"listId":{"ref":"fetch.list.id"}}},"next":"done","else":"done"},
	"done":{"kind":"end"}}}`, reviewer.SubjectID))
	start := func(key string) wf.Run {
		t.Helper()
		receipt, err := f.StartWorkflow(ctx, p, "assign", "run", wf.Input{ID: source.ID}, key)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		return f.run(receipt.ID)
	}
	wait := start("visible")
	task, err := f.Get(ctx, reviewer, "Task", wait.TaskID)
	if err != nil || task.Values["listId"] != list.ID {
		t.Fatal(wait, task, err)
	}
	grant.FieldAccess = map[string]metadata.AccessLevel{"list": metadata.AccessNone}
	if err := r.publishACL(ctx, p, "Task", records.ObjectACL{Grants: []records.RoleGrant{grant}}); err != nil {
		t.Fatal(err)
	}
	if run := start("hidden"); run.Status != "failed" || run.TaskID != "" {
		t.Fatal("copied the hidden list", run)
	}
}

// P0: a workflow read is not permission to publish a hidden value in a Task.
func TestWorkflowAssignmentChecksInitiatorFormulaInput(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{"level":{"type":"short_text","settings":{"visible":false,"rules":{"visible":[{"field":"name","op":"eq","value":"Public"}]}}}}}`)},
	})
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r, pool, p, queue}
	sources := map[string]string{}
	for _, name := range []string{"Public", "Private"} {
		source := fCreate(t, r, p, "Note", map[string]any{"name": name, "level": "high"})
		row, err := f.Get(ctx, p, "Note", source.ID)
		if visible := row.RuleStates["level"].Visible; err != nil || visible == nil || *visible != (name == "Public") {
			t.Fatal("unexpected visibility", name, row.RuleStates, err)
		}
		sources[name] = source.ID
	}
	for key, binding := range map[string]string{"formula": `{"expression":"TRIM({fetch.level})"}`, "direct": `{"ref":"fetch.level"}`} {
		f.publish(key, fmt.Sprintf(`{"label":"Assign","object":"Note","scope":"record","placements":["button"],"start":"fetch","nodes":{
		"fetch":{"kind":"read","object":"Note","id":{"ref":"context.id"},"fields":["level"],"next":"ask"},
		"ask":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"fields":{"priority":%s}},"next":"done","else":"done"},
		"done":{"kind":"end"}}}`, binding))
		for name, status := range map[string]string{"Public": "waiting", "Private": "failed"} {
			run, err := f.StartWorkflow(ctx, p, key, "run", wf.Input{ID: sources[name]}, key+name)
			if err != nil {
				t.Fatal(err)
			}
			f.drain()
			if got := f.run(run.ID); got.Status != status || got.Node != "ask" {
				t.Fatal(key, name, got)
			}
		}
	}
	f.publish("caption", `{"label":"Assign","object":"Note","scope":"record","placements":["button"],"start":"fetch","nodes":{
	"fetch":{"kind":"read","object":"Note","id":{"ref":"context.id"},"fields":["level"],"next":"ask"},
	"ask":{"kind":"approval","assignee":{"ref":"context.actor"},"task":{"template":true,"fields":{},"title":"Check {fetch.level}"},"next":"done","else":"done"},
	"done":{"kind":"end"}}}`)
	for name, title := range map[string]string{"Public": "Check high", "Private": "Check …"} {
		receipt, err := f.StartWorkflow(ctx, p, "caption", "run", wf.Input{ID: sources[name]}, "caption"+name)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		run := f.run(receipt.ID)
		task, err := f.Get(ctx, p, "Task", run.TaskID)
		if err != nil || run.Task.Title != title || task.Values["name"] != title {
			t.Fatal(name, run.Task.Title, task.Values["name"], err)
		}
	}
}
