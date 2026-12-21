package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestWorkflowDirectHTTPExecution(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	const origin = "https://api.example.org"
	calls := 0
	f.RecordRepository = f.WithWorkflowRequests(integrations.WorkflowRequests{
		Origins: integrations.WorkflowOrigins{origin},
		Send: func(_ context.Context, id string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
			calls++
			if id == "" || p.URL != origin+"/invoices" || p.Method != "PATCH" || string(p.Body) != `{"amount":3}` {
				t.Fatal(id, p)
			}
			return workflows.HTTPResponse{Status: 409, ContentType: "application/json", Body: map[string]any{"result": "duplicate"}}, nil
		},
	})
	if list, err := f.WorkflowHTTPOrigins(ctx, f.admin); err != nil || len(list) != 1 || list[0] != origin {
		t.Fatal(list, err)
	}
	unprivileged := iam.Principal{SubjectID: records.NewID()}
	if list, err := f.WorkflowHTTPOrigins(ctx, unprivileged); err == nil || len(list) != 0 {
		t.Fatal("origin discovery without administrator", list, err)
	}
	draft := f.publish("fetch", `{"label":"Fetch","object":"Note","scope":"object","placements":["button"],"parameters":{"path":{"kind":"text","required":true}},"start":"request","nodes":{
	"request":{"kind":"http","http":{"origin":"https://api.example.org","method":"PATCH","url":{"ref":"input.path"},"bodyEntries":[{"key":{"literal":"amount"},"value":{"literal":3}}]},"next":"gate"},
	"gate":{"kind":"condition","test":{"expression":"{request.status} > 399"},"next":"record","else":"finish"},
	"record":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"ref":"request.contentType"},"qty":{"ref":"request.status"}}}],"next":"finish"},
	"finish":{"kind":"end","result":{"ref":"request.body"}}}}`)
	run := func(path, token string) workflows.Run {
		receipt, err := f.StartWorkflow(ctx, f.admin, "fetch", "run", workflows.Input{Values: map[string]any{"path": path}}, token)
		if err != nil {
			t.Fatal(err)
		}
		f.drain()
		return f.run(receipt.ID)
	}
	completed := run("/invoices", "accepted")
	if completed.Status != "completed" || calls != 1 || completed.Result.(map[string]any)["result"] != "duplicate" {
		t.Fatal(completed)
	}
	if rows := f.rows(); len(rows) != 1 || rows[0].Values["name"] != "application/json" || rows[0].Values["qty"] != int64(409) {
		t.Fatal(rows)
	}
	if failed := run("https://other.example.org/invoices", "differentOrigin"); failed.Status != "failed" || calls != 1 {
		t.Fatal(failed)
	}
	f.RecordRepository = f.WithWorkflowRequests(integrations.WorkflowRequests{})
	if failed := run("/invoices", "disabled"); failed.Status != "failed" || calls != 1 {
		t.Fatal(failed)
	}
	if _, err := f.PublishWorkflow(ctx, f.admin, "fetch", draft.Revision, true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
}

type workflowHTTPReceiver struct{ bodies []map[string]any }

func captureHTTP(f *workflowFixture) *workflowHTTPReceiver {
	receiver := &workflowHTTPReceiver{}
	f.RecordRepository = f.WithWorkflowRequests(integrations.WorkflowRequests{
		Origins: integrations.WorkflowOrigins{"https://api.example.org"},
		Send: func(_ context.Context, _ string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
			var body map[string]any
			if err := json.Unmarshal(p.Body, &body); err != nil {
				f.Fatal(err)
			}
			receiver.bodies = append(receiver.bodies, body)
			return workflows.HTTPResponse{Status: 204}, nil
		},
	})
	return receiver
}

func TestWorkflowHTTPSelectedFields(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	receiver := captureHTTP(f)
	row, err := f.Create(ctx, f.admin, "Note", records.Change{Values: map[string]any{"name": "Order", "qty": 1}})
	if err != nil {
		t.Fatal(err)
	}
	f.publish("send", `{"label":"Send","object":"Note","scope":"record","trigger":{"events":["update"],"fields":["qty"]},"start":"send","nodes":{
	"send":{"kind":"http","http":{"origin":"https://api.example.org","method":"POST","url":{"literal":"/notes"},"bodyMode":"fields","bodyFields":["name"]},"next":"done"},
	"done":{"kind":"end"}}}`)
	if _, err := f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"qty": 2}}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	history, err := f.History(ctx, f.admin, records.Ref{Object: "Note", ID: row.ID}, records.HistoryQuery{Action: "update"})
	if err != nil || len(history.Items) != 1 {
		t.Fatal(history, err)
	}
	want := map[string]any{"event": "update", "object": "Note", "id": row.ID, "timestamp": history.Items[0].At.Format(time.RFC3339Nano), "data": map[string]any{"name": "Order"}}
	if bodies := receiver.bodies; len(bodies) != 1 || !reflect.DeepEqual(bodies[0], want) {
		t.Fatalf("got %v, want %v", bodies, want)
	}
}

func TestWorkflowHTTPRecordButton(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	receiver := captureHTTP(f)
	row, err := f.Create(ctx, f.admin, "Note", records.Change{Values: map[string]any{"name": "Manual", "qty": 42}})
	if err != nil {
		t.Fatal(err)
	}
	f.publish("send", `{"label":"Send","object":"Note","scope":"record","placements":["button"],"start":"send","nodes":{
	"send":{"kind":"http","http":{"origin":"https://api.example.org","method":"POST","url":{"literal":"/notes"},"bodyMode":"record"},"next":"done"},
	"done":{"kind":"end"}}}`)
	receipt, err := f.StartWorkflow(ctx, f.admin, "send", "run", workflows.Input{ID: row.ID}, "sendManual")
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	if run := f.run(receipt.ID); run.Status != "completed" || len(receiver.bodies) != 1 {
		t.Fatal(run, receiver.bodies)
	}
	got := receiver.bodies[0]
	data, _ := got["data"].(map[string]any)
	stamp, _ := got["timestamp"].(string)
	if _, err := time.Parse(time.RFC3339Nano, stamp); err != nil || len(got) != 5 || got["id"] != row.ID || got["event"] != "button" || got["object"] != "Note" || data["name"] != "Manual" || data["qty"] != float64(42) {
		t.Fatal(got)
	}
}

func TestWorkflowHTTPChangesAfterApproval(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	receiver := captureHTTP(f)
	row, err := f.Create(ctx, f.admin, "Note", records.Change{Values: map[string]any{"name": "Order", "qty": 42}})
	if err != nil {
		t.Fatal(err)
	}
	f.publish("changed", `{"label":"Notify","object":"Note","scope":"record","trigger":{"conditions":[
		{"events":["update"],"fields":["qty"]},
		{"events":["update"],"beforeFilter":{"field":"qty","op":"eq","value":42}}
	]},"start":"review","nodes":{
	"review":{"kind":"approval","assignee":{"ref":"context.actor"},"next":"split","else":"done"},
	"split":{"kind":"parallel","branches":[
		{"start":"send","nodes":{"send":{"kind":"http","http":{"origin":"https://api.example.org","method":"POST","url":{"literal":"/notes"},"bodyMode":"changes"}}}},
		{"start":"end","nodes":{"end":{"kind":"end"}}}
	]},"done":{"kind":"end"}}}`)
	row, err = f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": "Order", "qty": nil}})
	if err != nil {
		t.Fatal(err)
	}
	f.drain()
	waiting, err := f.WorkflowInbox(ctx, f.admin)
	if err != nil || len(waiting) != 1 || len(receiver.bodies) != 0 {
		t.Fatal(waiting, receiver.bodies, err)
	}
	history, err := f.History(ctx, f.admin, records.Ref{Object: "Note", ID: row.ID}, records.HistoryQuery{Action: "update"})
	if err != nil || len(history.Items) != 1 {
		t.Fatal(history, err)
	}
	if _, err := f.Update(ctx, f.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": "Edited", "qty": 15}}); err != nil {
		t.Fatal(err)
	}
	answer := workflows.Answer{Node: "review", Values: map[string]any{"approved": true}}
	if err := f.RespondWorkflow(ctx, f.admin, waiting[0].ID, "answer", answer); err != nil {
		t.Fatal(err)
	}
	f.drain()
	want := map[string]any{"event": "update", "object": "Note", "id": row.ID, "timestamp": history.Items[0].At.Format(time.RFC3339Nano),
		"data": map[string]any{"before": map[string]any{"qty": float64(42)}, "after": map[string]any{"qty": nil}}}
	if bodies := receiver.bodies; len(bodies) != 1 || !reflect.DeepEqual(bodies[0], want) {
		t.Fatalf("got %v, want %v", bodies, want)
	}
}

func TestWorkflowHTTPDeletedRecordFields(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	receiver := captureHTTP(f)
	row, err := f.Create(ctx, f.admin, "Note", records.Change{Values: map[string]any{"name": "Old", "qty": 42}})
	if err != nil {
		t.Fatal(err)
	}
	f.publish("removed", `{"label":"Removed","object":"Note","scope":"record","trigger":{"events":["delete"]},"start":"send","nodes":{
	"send":{"kind":"http","http":{"origin":"https://api.example.org","method":"POST","url":{"literal":"/notes"},"bodyMode":"fields","bodyFields":["name"]},"next":"done"},
	"done":{"kind":"end"}}}`)
	if err := f.Delete(ctx, f.admin, "Note", row.ID, row.Version); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if bodies := receiver.bodies; len(bodies) != 1 || bodies[0]["event"] != "delete" || !reflect.DeepEqual(bodies[0]["data"], map[string]any{"name": "Old"}) {
		t.Fatal(bodies)
	}
}

func TestWorkflowHTTPChangesRespectLiveFeedAccess(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"detail":{"type":"short_text"}}}`)}})
	queue, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	accounts := r.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Editor", "key": "editor", "users": []any{map[string]any{"id": key.UserID}}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}, {RoleID: role.ID, Action: "read_feed", Scope: "all"}}
	publish := func() {
		t.Helper()
		if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	publish()
	row := fCreate(t, r, admin, "Note", map[string]any{"name": "Old", "detail": "Hidden"})
	var received []workflows.HTTPRecord
	hooks, err := integrations.NewOutbound(r, make([]byte, 32), func(_ context.Context, _, _ string, body, _ []byte, _ map[string]string) (int, error) {
		var message workflows.HTTPRecord
		if err := json.Unmarshal(body, &message); err != nil {
			t.Fatal(err)
		}
		received = append(received, message)
		return 204, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := hooks.Subscribe(ctx, admin, integrations.Subscribe{KeyID: key.ID, Object: "Note", Actions: []string{"create"}, Endpoint: "https://receiver.example.test/notify"})
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository.WithWorkflowTransport(hooks), pool, admin, queue}
	accepted := checkHTTPActionPublication(t, &f, api, target.ID, row.ID)
	if len(received) != 1 || received[0].Event != "api" || f.run(accepted.ID).Status != "completed" {
		t.Fatal("failed to deliver the original record", received)
	}
	received = nil
	row, err = f.Update(ctx, api, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": "New", "detail": "Private"}})
	if err != nil {
		t.Fatal(err)
	}
	grants[2].Fields = []string{"name"}
	publish()
	f.drain()
	want := map[string]any{"before": map[string]any{"name": "Old"}, "after": map[string]any{"name": "New"}}
	if len(received) != 1 || !reflect.DeepEqual(received[0].Data, want) {
		t.Fatal(received)
	}
	if _, err := f.Update(ctx, api, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"detail": "Only hidden data"}}); err != nil {
		t.Fatal(err)
	}
	f.drain()
	if len(received) != 1 {
		t.Fatal("hidden-only update delivered", received)
	}
}

// Both launch transports can use the current record. Republishing a process
// with a change-only body must stop new manual starts before any job is queued.
func checkHTTPActionPublication(t *testing.T, f *workflowFixture, api iam.Principal, destination, recordID string) workflows.Receipt {
	t.Helper()
	ctx, admin := t.Context(), f.admin
	definition := func(mode string) string {
		return fmt.Sprintf(`{"label":"Send","object":"Note","scope":"record","trigger":{"events":["update"]},"start":"send","nodes":{
		"send":{"kind":"http","destination":%q,"http":{"bodyMode":%q},"next":"done"},"done":{"kind":"end"}}}`, destination, mode)
	}
	f.publish("send", definition("record"))
	edit := workflows.ActionEdit{Process: "send", Settings: workflows.ActionSettings{
		Label: "Send", Object: "Note", Scope: "record", Placements: []string{"button", "api"},
	}}
	action, err := f.SaveAction(ctx, admin, "sendNote", edit)
	if err != nil {
		t.Fatal(err)
	}
	input := workflows.Input{ID: recordID}
	for _, actor := range []iam.Principal{admin, api} {
		if actions, err := f.WorkflowActions(ctx, actor); err != nil || len(actions) != 1 || actions[0].Key != "sendNote" {
			t.Fatal("compatible action missing", actions, err)
		}
		if _, err := f.StartWorkflow(ctx, actor, "sendNote", "preview", input, ""); err != nil {
			t.Fatal("rejected record preview", err)
		}
	}
	accepted, err := f.StartWorkflow(ctx, api, "sendNote", "run", input, "record")
	if err != nil {
		t.Fatal(err)
	}
	f.publish("send", definition("changes"))
	if _, err := f.SaveAction(ctx, api, "sendNote", action.ActionEdit); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("reported settings compatibility before authorization", err)
	}
	if _, err := f.SaveAction(ctx, admin, "sendNote", action.ActionEdit); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted a manual action requiring a journal event", err)
	}
	for _, actor := range []iam.Principal{admin, api} {
		if actions, err := f.WorkflowActions(ctx, actor); err != nil || len(actions) != 0 {
			t.Fatal("advertised an event-only action", actions, err)
		}
		for _, mode := range []string{"preview", "run"} {
			if _, err := f.StartWorkflow(ctx, actor, "sendNote", mode, input, "manual"); !errors.Is(err, records.ErrNotFound) {
				t.Fatal("accepted a launch without a journal event", mode, err)
			}
		}
	}
	if replay, err := f.StartWorkflow(ctx, api, "sendNote", "run", input, "record"); err != nil || replay != accepted {
		t.Fatal("lost accepted receipt", replay, err)
	}
	f.drain()
	return accepted
}
