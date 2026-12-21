package postgres

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
)

func TestActionSubscriptionsFollowPublication(t *testing.T) {
	ctx := t.Context()
	s := watchOutgoing(workflowDB(t))
	edit := wf.ActionEdit{Settings: wf.ActionSettings{Object: "Note", Scope: "record", Label: "Review", Placements: []string{"button"}, Button: wf.Button{Placement: "menu"}}}
	for _, key := range []string{"review", "alternate"} {
		if _, err := s.SaveAction(ctx, s.admin, key, edit); err != nil {
			t.Fatal(err)
		}
	}
	check := func(key string, expected ...actionSubscriber) {
		t.Helper()
		err := s.RecordRepository.run(ctx, s.admin, func(tx *recordTx) error {
			got, err := tx.actionSubscribers(key)
			if !slices.Equal(got, expected) {
				t.Errorf("%s subscribers %+v, want %+v", key, got, expected)
			}
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		action, err := s.ManagedAction(ctx, s.admin, key)
		if err != nil || action.Settings.Button.Placement != "menu" || (action.Published != 0) != (len(expected) > 0) {
			t.Fatal("wrong managed action", action, err)
		}
	}
	check("review")
	const graph = `{"label":"Review","scope":"record","object":"Note","actionKey":"review","start":"end","nodes":{"end":{"kind":"end"}}}`
	b := s.publish("second", graph)
	a := s.publish("first", graph)
	first, second := actionSubscriber{process: "first"}, actionSubscriber{process: "second"}
	check("review", first, second)
	drafts, err := s.WorkflowDrafts(ctx, s.admin, "", 10)
	if err != nil || len(drafts.Items) != 2 || drafts.Items[0].ActionKey != "review" || !drafts.Items[0].PublishedAction {
		t.Fatal("missing trigger information", drafts, err)
	}

	rule := s.createRule(strings.Replace(outgoingInput, `"trigger":{"events":["create"]}`, `"actionKey":"review","trigger":{}`, 1))
	hook := actionSubscriber{outgoingID: rule.ID}
	check("review", first, second, hook)
	saved, err := s.Outgoing(ctx, s.admin, rule.ID)
	if err != nil || saved.ActionKey != "review" || !saved.Trigger.Empty() || !saved.KeepURL {
		t.Fatal("lost webhook action reference", saved, err)
	}
	// Draft edits must not route live launches, even across a pause and
	// resume of a different, previously published definition.
	a.Definition.ActionKey = "alternate"
	a, err = s.SaveWorkflow(ctx, s.admin, "first", a)
	if err != nil {
		t.Fatal(err)
	}
	check("review", first, second, hook)
	check("alternate")
	paused, err := s.PublishWorkflow(ctx, s.admin, "first", a.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	check("review", second, hook)
	drafts, err = s.WorkflowDrafts(ctx, s.admin, "", 10)
	if err != nil || len(drafts.Items) != 2 || drafts.Items[0].PublishedAction || !drafts.Items[0].PreviousAction || drafts.Items[0].ActionKey != "alternate" {
		t.Fatal("missing previous subscription", drafts, err)
	}
	resumed, err := s.ResumeWorkflow(ctx, s.admin, "first", paused.Revision, paused.PreviousVersion)
	if err != nil {
		t.Fatal(err)
	}
	check("review", first, second, hook)
	if _, err := s.PublishWorkflow(ctx, s.admin, "first", resumed.Revision, true); err != nil {
		t.Fatal(err)
	}
	check("alternate", first)
	check("review", second, hook)
	if err := s.DeleteWorkflow(ctx, s.admin, "second", b.Revision, b.Published); err != nil {
		t.Fatal(err)
	}
	check("review", hook)
	saved.ActionKey = "alternate"
	saved, err = s.SaveOutgoing(ctx, s.admin, saved.ID, saved.Revision, saved.RuleSettings)
	if err != nil {
		t.Fatal(err)
	}
	check("review")
	check("alternate", first, hook)
	for _, active := range []bool{false, true} {
		saved, err = s.ActivateOutgoing(ctx, s.admin, saved.ID, saved.Revision, active)
		if err != nil || saved.ActionKey != "alternate" {
			t.Fatal(saved, err)
		}
		if active {
			check("alternate", first, hook)
		} else {
			check("alternate", first)
		}
	}
	if err := s.DeleteOutgoing(ctx, s.admin, saved.ID, saved.Revision); err != nil {
		t.Fatal(err)
	}
	check("alternate", first)
}

func TestActionSubscriptionCompatibility(t *testing.T) {
	ctx := t.Context()
	s := watchOutgoing(workflowDB(t))
	draft := wf.Draft{Definition: wf.Definition{ActionKey: "review", Object: "Note", Label: "Check", Scope: "record", Start: "end",
		Nodes: map[string]wf.Node{"end": {Kind: "end"}}}}
	saved, err := s.SaveWorkflow(ctx, s.admin, "check", draft)
	if err != nil {
		t.Fatal("allow an unresolved draft", err)
	}
	if _, err := s.PublishWorkflow(ctx, s.admin, "check", saved.Revision, true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("published an unresolved action", err)
	}
	edit := wf.ActionEdit{Settings: wf.ActionSettings{Object: "Note", Scope: "record", Label: "Review", Placements: []string{"button"}}}
	action, err := s.SaveAction(ctx, s.admin, "review", edit)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.PublishWorkflow(ctx, s.admin, "check", saved.Revision, true); err != nil {
		t.Fatal(err)
	}
	action.Settings.Scope = "selection"
	if _, err := s.SaveAction(ctx, s.admin, action.Key, action.ActionEdit); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("invalidated an active subscriber", err)
	}
	saved.Definition.Parameters = wf.Parameters{"amount": {Kind: "integer", Required: true}}
	saved, err = s.SaveWorkflow(ctx, s.admin, "check", saved)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.PublishWorkflow(ctx, s.admin, "check", saved.Revision, true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted a subscriber requiring an input missing from the button", err)
	}
	legacy := edit
	legacy.Process = "check"
	if _, err := s.SaveAction(ctx, s.admin, "legacy", legacy); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"legacy", "missing", ""} {
		body := strings.Replace(outgoingInput, `"trigger":{"events":["create"]}`, `"actionKey":"`+key+`","trigger":{}`, 1)
		if _, _, err := s.server.execute(t, "POST", outgoingPath, body, ""); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("subscribed to a non-standalone action", key, err)
		}
	}
	if _, err := s.PublishWorkflow(ctx, s.admin, "check", saved.Revision, false); err != nil {
		t.Fatal(err)
	}
	rule := s.createRule(strings.Replace(outgoingInput, `"trigger":{"events":["create"]}`, `"actionKey":"review","trigger":{}`, 1))
	action.Settings.Scope = "object"
	if _, err := s.SaveAction(ctx, s.admin, action.Key, action.ActionEdit); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("invalidated an active webhook", err)
	}
	paused, err := s.ActivateOutgoing(ctx, s.admin, rule.ID, rule.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveAction(ctx, s.admin, action.Key, action.ActionEdit); err != nil {
		t.Fatal("inactive handlers blocked an edit", err)
	}
	if _, err := s.ActivateOutgoing(ctx, s.admin, rule.ID, paused.Revision, true); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("resumed an incompatible webhook", err)
	}
}

func TestActionSubscriptionGrants(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"}}}`)}})
	editor := discussionMember(t, r, admin, "editor@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Editor", "key": "editor", "users": []any{map[string]any{"id": editor.SubjectID}}})
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	for _, resource := range []string{"automations", "outgoing"} {
		r.publishAdminPolicy(t, resource, `{"editor":{"read":{},"update":{}}}`)
	}
	r.publishAdminPolicy(t, "triggers", `{"editor":{"update":{}}}`)
	s := watchOutgoing(&workflowFixture{t, r.RecordRepository, pool, admin, nil})
	edit := wf.ActionEdit{Settings: wf.ActionSettings{Object: "Note", Scope: "record", Label: "Review", Placements: []string{"button"}}}
	if _, err := s.SaveAction(ctx, admin, "review", edit); err != nil {
		t.Fatal(err)
	}
	active := s.publish("check", `{"label":"Check","object":"Note","scope":"record","actionKey":"review","start":"finish","nodes":{"finish":{"kind":"end"}}}`)
	rule := s.createRule(strings.Replace(outgoingInput, `"trigger":{"events":["create"]}`, `"actionKey":"review","trigger":{}`, 1))
	r.publishAdminPolicy(t, "actions", `{"editor":{"read":{}}}`)
	if _, err := s.PublishWorkflow(ctx, editor, "check", active.Revision, false); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("disabled a listener without permission", err)
	}
	if _, err := s.ActivateOutgoing(ctx, editor, rule.ID, rule.Revision, false); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("disabled a webhook without permission", err)
	}
	if err := s.DeleteOutgoing(ctx, editor, rule.ID, rule.Revision); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("removed a listener without permission", err)
	}
	active.Definition.ActionKey = ""
	if _, err := s.SaveWorkflow(ctx, editor, "check", active); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("detached an action without permission", err)
	}
	r.publishAdminPolicy(t, "actions", `{"editor":{"read":{},"update":{}}}`)
	if _, err := s.PublishWorkflow(ctx, editor, "check", active.Revision, false); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteOutgoing(ctx, editor, rule.ID, rule.Revision); err != nil {
		t.Fatal(err)
	}
}
