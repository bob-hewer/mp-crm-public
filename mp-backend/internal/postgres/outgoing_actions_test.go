package postgres

import (
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func TestOutgoingRecordAction(t *testing.T) {
	s := watchOutgoing(workflowDB(t))
	ctx := t.Context()
	rule := s.createRule(strings.Replace(outgoingInput, `"events":["create"]`, "", 1))
	row := fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Current", "qty": 5})
	s.receive(0)
	edit := `{"revision":0,"outgoingId":"` + rule.ID + `","settings":{"label":"Send","scope":"record","object":"Note","placements":["button"]}}`
	status, _, err := s.server.execute(t, "PUT", "/admin/workflow-actions/send", edit, "")
	if status != 200 || err != nil {
		t.Fatal(status, err)
	}
	saved, err := s.Outgoing(ctx, s.admin, rule.ID)
	if err != nil || !saved.Active || saved.Revision != rule.Revision {
		t.Fatal("saving an action changed the rule", err)
	}
	assertVisible := func(want bool) {
		t.Helper()
		list, err := s.WorkflowActions(ctx, s.admin)
		if err != nil || (len(list) != 0) != want || want && (len(list) != 1 || !list[0].Outgoing || list[0].Key != "send" || list[0].Scope != "record") {
			t.Fatal(list, err)
		}
	}
	assertVisible(true)
	input := workflows.Input{ID: row.ID}
	if _, err := s.StartWorkflow(ctx, s.admin, "send", "preview", workflows.Input{IDs: []string{row.ID}}, ""); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted selection in place of a record", err)
	}
	if _, err := s.StartWorkflow(ctx, s.admin, "send", "preview", input, ""); err != nil {
		t.Fatal(err)
	}
	s.receive(0)
	receipt, err := s.StartWorkflow(ctx, s.admin, "send", "run", input, "one")
	if err != nil || !records.ValidID(receipt.ID) {
		t.Fatal(receipt, err)
	}
	if got := s.record("action"); got.ID != row.ID || len(got.Data) != 1 || got.Data["name"] != "Current" {
		t.Fatal(got)
	}
	if _, err := s.ActivateOutgoing(ctx, s.admin, rule.ID, 1, false); err != nil {
		t.Fatal(err)
	}
	assertVisible(false)
	if _, err := s.StartWorkflow(ctx, s.admin, "send", "run", input, "two"); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("disabled rule started", err)
	}
	if _, err := s.ActivateOutgoing(ctx, s.admin, rule.ID, 2, true); err != nil {
		t.Fatal(err)
	}
	assertVisible(true)
	if err := s.DeleteOutgoing(ctx, s.admin, rule.ID, 3); err != nil {
		t.Fatal(err)
	}
	assertVisible(false)
}

func TestOutgoingGlobalAction(t *testing.T) {
	s := watchOutgoing(workflowDB(t))
	ctx := t.Context()
	const ruleInput = `{"label":"Refresh","active":false,"scope":"global","object":"","trigger":{},
 "parameters":{"region":{"kind":"text","required":true}},
 "http":{"origin":"https://receiver.example.test","method":"POST","url":{"literal":"/regions"},"bodyMode":"raw","rawBody":"Sync {{input.region}}"}}`
	rule := s.createRule(ruleInput)
	if rule.Object != "" || rule.Scope != "global" {
		t.Fatal(rule)
	}
	const settings = `"settings":{"scope":"global","label":"Start","object":"","placements":["api","button"],"parameters":{"region":{"kind":"text","required":true}}}`
	edit := `{"revision":0,"outgoingId":"` + rule.ID + `",` + settings + `}`
	if status, _, err := s.server.execute(t, "PUT", "/admin/workflow-actions/sync", edit, ""); err != nil || status != 200 {
		t.Fatal("save action on inactive rule", err)
	}
	if list, err := s.WorkflowActions(ctx, s.admin); err != nil || len(list) != 0 {
		t.Fatal(list, err)
	}
	example := strings.Replace(ruleInput, `"trigger":{}`, `"values":{"region":"sample"},"trigger":{}`, 1)
	if code, body, err := s.server.execute(t, "POST", outgoingPath+"/preview", example, ""); err != nil || code != 200 || !strings.Contains(body, "Sync sample") {
		t.Fatal("disabled preview", err, body)
	}
	s.receive(0)
	if _, err := s.ActivateOutgoing(ctx, s.admin, rule.ID, 1, true); err != nil {
		t.Fatal(err)
	}
	list, err := s.WorkflowActions(ctx, s.admin)
	if err != nil || len(list) != 1 || !list[0].Outgoing || list[0].Scope != "global" || !list[0].Parameters["region"].Required {
		t.Fatal(list, err)
	}
	input := workflows.Input{Values: map[string]any{"region": "north"}}
	for _, bad := range []workflows.Input{{}, {ID: records.NewID(), Values: input.Values}, {IDs: []string{records.NewID()}, Values: input.Values}} {
		if _, err := s.StartWorkflow(ctx, s.admin, "sync", "preview", bad, ""); err == nil {
			t.Fatal("accepted invalid global context")
		}
	}
	for range 2 {
		if _, err := s.StartWorkflow(ctx, s.admin, "sync", "run", input, "sync-north"); err != nil {
			t.Fatal(err)
		}
	}
	s.receive(1)
	if string(s.got[0].Body) != "Sync north" {
		t.Fatal(string(s.got[0].Body))
	}
}

func TestOutgoingActionAccess(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	caller := discussionMember(t, r, admin, "caller@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Caller", "key": "caller", "users": []any{map[string]any{"id": caller.SubjectID}}})
	grant := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
	if err := r.publishACL(ctx, admin, "Note", grant); err != nil {
		t.Fatal(err)
	}
	r.publishAdminPolicy(t, "actions", `{"caller":{"read":{},"create":{}}}`)
	queue, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	s := watchOutgoing(&workflowFixture{t, r.RecordRepository, pool, admin, queue})
	row := fCreate(t, r, admin, "Note", map[string]any{"name": "Current"})
	second := fCreate(t, r, admin, "Note", map[string]any{"name": "Second"})
	rule := s.createRule(outgoingInput)
	edit := workflows.ActionEdit{OutgoingID: rule.ID, Settings: workflows.ActionSettings{Label: "Send", Object: "Note", Scope: "record", Placements: []string{"button"}}}
	if _, err := s.SaveAction(ctx, caller, "send", edit); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("bound a webhook without permission to edit it", err)
	}
	if _, err := s.SaveAction(ctx, admin, "send", edit); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ManagedAction(ctx, caller, "send"); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("exposed webhook settings to an action editor", err)
	}
	input := workflows.Input{ID: row.ID}
	if _, err := s.StartWorkflow(ctx, caller, "send", "run", input, "allowed"); err != nil {
		t.Fatal(err)
	}
	s.receive(1)
	if _, err := s.StartWorkflow(ctx, caller, "send", "run", input, "queued"); err != nil {
		t.Fatal(err)
	}
	// Revocation while a batch is queued also invalidates every member.
	batched := s.createRule(strings.Replace(outgoingInput, `"method"`, `"batchSize":10,"method"`, 1))
	edit.OutgoingID, edit.Settings.Scope = batched.ID, "selection"
	if _, err := s.SaveAction(ctx, admin, "dispatch", edit); err != nil {
		t.Fatal(err)
	}
	selection := workflows.Input{IDs: []string{row.ID, second.ID}}
	if _, err := s.StartWorkflow(ctx, caller, "dispatch", "run", selection, "queued-selection"); err != nil {
		t.Fatal(err)
	}
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	s.receive(0)
	if _, err := s.StartWorkflow(ctx, caller, "send", "run", input, "revoked"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("launched after losing read access", err)
	}
}
