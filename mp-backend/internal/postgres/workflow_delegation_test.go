package postgres

import (
	"errors"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestWorkflowGraphDelegation(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	editor := discussionMember(t, r, admin, "designer@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Designer", "key": "designer", "users": []any{map[string]any{"id": editor.SubjectID}}})
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	draft := wf.Draft{Definition: wf.Definition{Object: "Note", Label: "Review", Scope: "object", Start: "finish",
		Nodes: map[string]wf.Node{"finish": {Kind: "end"}}}}
	r.publishAdminPolicy(t, "automations", `{"designer":{"read":{},"create":{}}}`)
	withButton := draft
	withButton.Definition.Placements = []string{"button"}
	if _, err := r.SaveWorkflow(ctx, editor, "review", withButton); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("graph grant created a button", err)
	}
	saved, err := r.SaveWorkflow(ctx, editor, "review", draft)
	if err != nil || saved.Revision != 1 {
		t.Fatal(saved, err)
	}
	if _, err := r.SaveWorkflow(ctx, editor, "review", saved); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("create grant modified a draft", err)
	}
	r.publishAdminPolicy(t, "automations", `{"designer":{"read":{},"update":{}}}`)
	if _, err := r.SaveWorkflow(ctx, editor, "other", draft); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("update grant created a draft", err)
	}
	saved.Definition.Placements = []string{"button"}
	if _, err := r.SaveWorkflow(ctx, editor, "review", saved); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("graph update created a button", err)
	}
	r.publishAdminPolicy(t, "actions", `{"designer":{"create":{}}}`)
	if _, err := r.SaveWorkflow(ctx, editor, "review", saved); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("created a button without view", err)
	}
	r.publishAdminPolicy(t, "actions", `{"designer":{"read":{},"create":{}}}`)
	saved, err = r.SaveWorkflow(ctx, editor, "review", saved)
	if err != nil {
		t.Fatal(err)
	}
	saved, err = r.WorkflowDraft(ctx, editor, "review")
	if err != nil || saved.Definition.Start != "finish" || len(saved.Definition.Placements) != 1 {
		t.Fatal(saved, err)
	}
	modified := saved
	modified.Definition.Placements = []string{"api"}
	if _, err := r.SaveWorkflow(ctx, editor, "review", modified); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("graph update redirected the manual launch", err)
	}
	saved.Definition.Trigger.Pipeline = true
	saved.Definition.Scope = "record"
	if _, err := r.SaveWorkflow(ctx, editor, "review", saved); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("graph update changed button scope", err)
	}
	saved.Definition.Scope = "object"
	saved.Definition.Trigger.Pipeline = false
	saved.Definition.Start = "other"
	saved.Definition.Nodes = map[string]wf.Node{"other": {Kind: "end"}}
	saved, err = r.SaveWorkflow(ctx, editor, "review", saved)
	if err != nil || len(saved.Definition.Placements) != 1 {
		t.Fatal(saved, err)
	}
	if _, err := r.PublishWorkflow(ctx, editor, "review", saved.Revision, true); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("published without trigger grant", err)
	}
	r.publishAdminPolicy(t, "triggers", `{"designer":{"update":{}}}`)
	live, err := r.PublishWorkflow(ctx, editor, "review", saved.Revision, true)
	if err != nil || live.Published != saved.Revision {
		t.Fatal(live, err)
	}
	// A scheduled workflow belongs to its publisher. It needs no permission
	// to manage the underlying job queue and must not run as an administrator.
	for _, action := range []string{"read", "create", "update"} {
		if allowed, err := r.CanAccessResource(ctx, editor, "admin", "jobs", action); err != nil || allowed {
			t.Fatal("unexpected queue permission", action, err)
		}
	}
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := r.StartWorkflow(ctx, admin, "review", "run", wf.Input{}, "other-user")
	if err != nil {
		t.Fatal(err)
	}
	if history, err := r.WorkflowRuns(ctx, editor, "review", "", 10); err != nil || len(history.Items) != 0 {
		t.Fatal("editor listed another initiator's run", history, err)
	}
	if _, err := r.WorkflowMonitor(ctx, editor, "", 10); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("delegated publisher reached assignment monitoring", err)
	}
	if _, err := r.WorkflowRun(ctx, editor, foreign.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("editor opened another initiator's run", err)
	}
	daily, err := r.SaveWorkflow(ctx, admin, "daily", draft)
	if err != nil {
		t.Fatal(err)
	}
	daily.Definition.Trigger = wf.Trigger{Cron: "30 9 * * *", Zone: "Europe/Moscow"}
	// The publisher may read notes but cannot create them.
	denied := daily
	denied.Definition.Nodes = map[string]wf.Node{"finish": {Kind: "command", Commands: []wf.Command{
		{Op: "create", Object: "Note", Values: wf.Bindings{"name": {Literal: []byte(`"Daily"`)}}},
	}}}
	denied, err = r.SaveWorkflow(ctx, editor, "daily", denied)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.PublishWorkflow(ctx, editor, "daily", denied.Revision, true); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("publisher installed a command outside their grants", err)
	}
	daily.Revision = denied.Revision
	daily, err = r.SaveWorkflow(ctx, editor, "daily", daily)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.PublishWorkflow(ctx, editor, "daily", daily.Revision, true); err != nil {
		t.Fatal(err)
	}
	if visible, err := r.WorkflowDraft(ctx, editor, "daily"); err != nil || visible.Published != daily.Revision || visible.Definition.Trigger.Cron != daily.Definition.Trigger.Cron {
		t.Fatal("reading a schedule required queue grants", visible, err)
	}
	if _, err := pool.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET due=now() WHERE kind=$1 AND state='queued'", wf.ScheduleKind); err != nil {
		t.Fatal(err)
	}
	job, err := q.Claim(ctx, []string{wf.ScheduleKind}, time.Minute)
	if err != nil || job.SubjectID != editor.SubjectID {
		t.Fatal("schedule lost the publisher", job.SubjectID, err)
	}
	if _, err := r.RunOccurrence(ctx, job); err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, admin, q}
	f.drain()
	runs, err := r.WorkflowRuns(ctx, editor, "daily", "", 10)
	if err != nil || len(runs.Items) != 1 || runs.Items[0].Status != "completed" {
		t.Fatal("publisher did not see their scheduled run", runs, err)
	}
	page, err := r.WorkflowRuns(ctx, admin, "daily", "", 10)
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != runs.Items[0].ID || page.Items[0].ActorLabel == "" {
		t.Fatal("administrator did not see the publisher's scheduled run", page, err)
	}
	if run, err := r.WorkflowRun(ctx, admin, runs.Items[0].ID); err != nil || run.CanControl || run.Result != nil || run.Status != "completed" {
		t.Fatal("scheduled run audit", run, err)
	}
	restricted := f.publish("restricted", `{"label":"Restricted","object":"Note","scope":"object","start":"add",
		"nodes":{"add":{"kind":"command","commands":[{"op":"create","object":"Note"}]}}}`)
	off, err := r.PublishWorkflow(ctx, admin, "restricted", restricted.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	off.Definition = draft.Definition
	off, err = r.SaveWorkflow(ctx, editor, "restricted", off)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.ResumeWorkflow(ctx, editor, "restricted", off.Revision, restricted.Published); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("resumed an administrator's command using a permitted draft", err)
	}
	r.publishAdminPolicy(t, "automations", `{"designer":{"read":{}}}`)
	if _, err := r.PublishWorkflow(ctx, editor, "review", saved.Revision, false); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("deactivated with trigger grant only", err)
	}
	r.publishAdminPolicy(t, "actions", `{"designer":{"read":{},"update":{}}}`)
	saved.Definition.Button.Label = "Review note"
	modified = saved
	modified.Definition.Start = "changed"
	if _, err := r.SaveWorkflow(ctx, editor, "review", modified); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("graph reader edited the graph via the action", err)
	}
	saved, err = r.SaveWorkflow(ctx, editor, "review", saved)
	if err != nil || saved.Definition.Start != "other" {
		t.Fatal(saved, err)
	}
	r.publishAdminPolicy(t, "automations", `{"designer":{"update":{}}}`)
	projected, err := r.WorkflowDraft(ctx, editor, "review")
	if err != nil || len(projected.Definition.Nodes) != 0 {
		t.Fatal(projected, err)
	}
	projected.Definition.Button.Label = "Send"
	projected, err = r.SaveWorkflow(ctx, editor, "review", projected)
	if err != nil || len(projected.Definition.Nodes) != 0 {
		t.Fatal(projected, err)
	}
	full, err := r.WorkflowDraft(ctx, admin, "review")
	if err != nil || full.Definition.Start != "other" || full.Definition.Button.Label != "Send" {
		t.Fatal(full, err)
	}
}

func TestWorkflowWebhookDelegation(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	editor := discussionMember(t, r, admin, "publisher@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Publisher", "key": "publisher", "users": []any{map[string]any{"id": editor.SubjectID}}})
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	r.publishAdminPolicy(t, "automations", `{"publisher":{"read":{},"update":{}}}`)
	r.publishAdminPolicy(t, "triggers", `{"publisher":{"update":{}}}`)
	key, err := r.service.Accounts().IssueRecordKey(ctx, admin, "Dispatch", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	draft, err := r.SaveWorkflow(ctx, admin, "send", wf.Draft{Definition: wf.Definition{
		Label: "Dispatch", Object: "Note", Scope: "record", Placements: []string{"button"}, Trigger: wf.Trigger{WebhookKey: key.ID}, Start: "finish", Nodes: map[string]wf.Node{"finish": {Kind: "end"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if draft.IntegrationLabels[key.ID] == "" {
		t.Fatal("save response lost the integration caption")
	}
	for _, viewer := range []access.Principal{admin, editor} {
		view, err := r.WorkflowDraft(ctx, viewer, "send")
		if err != nil || (view.IntegrationLabels[key.ID] != "") != (viewer.SubjectID == admin.SubjectID) {
			t.Fatal("integration label must follow directory permissions", view.IntegrationLabels, err)
		}
	}
	list, err := r.WorkflowDrafts(ctx, editor, "", 10)
	if err != nil || len(list.Items) != 1 || !list.Items[0].Webhook || !list.Items[0].Combined || list.Items[0].PublishedWebhook {
		t.Fatal(list, err)
	}
	if _, err := r.PublishWorkflow(ctx, editor, "send", draft.Revision, true); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("activated a webhook without permission", err)
	}
	r.publishAdminPolicy(t, "webhooks", `{"publisher":{"update":{}}}`)
	live, err := r.PublishWorkflow(ctx, editor, "send", draft.Revision, true)
	if err != nil || !live.PublishedWebhook {
		t.Fatal(live, err)
	}
	r.publishAdminPolicy(t, "webhooks", `{"publisher":{}}`)
	live.Definition.Trigger.WebhookKey = ""
	next, err := r.SaveWorkflow(ctx, editor, "send", live)
	if err != nil || !next.PublishedWebhook {
		t.Fatal(next, err)
	}
	list, err = r.WorkflowDrafts(ctx, editor, "", 10)
	if err != nil || len(list.Items) != 1 || list.Items[0].Webhook || list.Items[0].Combined || !list.Items[0].PublishedWebhook {
		t.Fatal(list, err)
	}
	get, err := r.WorkflowDraft(ctx, editor, "send")
	if err != nil || !get.PublishedWebhook {
		t.Fatal(get, err)
	}
	for _, active := range []bool{false, true} {
		if _, err := r.PublishWorkflow(ctx, editor, "send", next.Revision, active); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("replaced active webhook without permission", active, err)
		}
	}
	r.publishAdminPolicy(t, "webhooks", `{"publisher":{"update":{}}}`)
	off, err := r.PublishWorkflow(ctx, editor, "send", next.Revision, false)
	if err != nil || off.Published != 0 || off.PublishedWebhook || off.PreviousVersion != live.Published || !off.PreviousWebhook {
		t.Fatal(off, err)
	}
	list, err = r.WorkflowDrafts(ctx, editor, "", 10)
	if err != nil || len(list.Items) != 1 || !list.Items[0].PreviousWebhook || list.Items[0].PreviousVersion != live.Published {
		t.Fatal("inactive webhook summary", list, err)
	}
	r.publishAdminPolicy(t, "webhooks", `{"publisher":{}}`)
	if _, err := r.ResumeWorkflow(ctx, editor, "send", off.Revision, off.PreviousVersion); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("resumed a webhook after losing permission", err)
	}
	resumed, err := r.ResumeWorkflow(ctx, admin, "send", off.Revision, off.PreviousVersion)
	if err != nil || !resumed.PublishedWebhook || resumed.Definition.Trigger.WebhookKey != "" || resumed.Published == live.Published {
		t.Fatal("expected a fresh webhook publication and an unchanged draft", resumed, err)
	}
	var publisher string
	if err := pool.QueryRow(ctx, "SELECT publisher::text FROM "+workflowVersions+" WHERE key='send' AND version=$1", resumed.Published).Scan(&publisher); err != nil || publisher != admin.SubjectID {
		t.Fatal("resumed with a previous publisher", publisher, err)
	}
}
