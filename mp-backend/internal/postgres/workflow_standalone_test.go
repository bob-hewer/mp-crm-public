package postgres

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
)

func TestStandaloneAction(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	h := replayHTTP{recordhttp.Handler{Repository: f.RecordRepository, Snapshot: f.snapshot}, f.admin}
	const path = "/admin/workflow-actions/check"
	const create = `{"revision":0,"settings":{"label":"Check","object":"Note","scope":"record","placements":["button","api"]}}`
	for _, target := range []string{`"process":"",`, `"outgoingId":"",`, `"process":null,`, `"process":"one","outgoingId":"two",`} {
		if _, _, err := h.execute(t, "PUT", path, "{"+target+create[1:], ""); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("invalid explicit target accepted", target, err)
		}
	}
	for _, method := range []string{"PUT", "GET"} {
		body := ""
		if method == "PUT" {
			body = create
		}
		code, raw, err := h.execute(t, method, path, body, "")
		var saved wf.ManagedAction
		if err != nil || code != 200 || json.Unmarshal([]byte(raw), &saved) != nil || saved.Key != "check" ||
			saved.Settings.Object != "Note" || saved.Published != 0 || saved.Revision != 1 ||
			strings.Contains(raw, `"process"`) || strings.Contains(raw, `"outgoingId"`) {
			t.Fatal(method, code, raw, err)
		}
	}
	if items, err := f.WorkflowActions(ctx, f.admin); err != nil || len(items) != 1 || items[0].Key != "check" || !items[0].Disabled {
		t.Fatal("expected a disabled button for an unbound action", items, err)
	}
	for _, mode := range []string{"preview", "run"} {
		if _, err := f.StartWorkflow(ctx, f.admin, "check", mode, wf.Input{}, "missing"); !errors.Is(err, records.ErrNotFound) {
			t.Fatal(mode, err)
		}
	}
	if _, _, err := h.execute(t, "PUT", path, create, ""); !errors.Is(err, records.ErrConflict) {
		t.Fatal("reused action key", err)
	}
}

func TestStandaloneActionDelegation(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	editor := discussionMember(t, r, admin, "editor@example.org")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Editor", "key": "designer", "users": []any{map[string]any{"id": editor.SubjectID}}})
	edit := wf.ActionEdit{Settings: wf.ActionSettings{Label: "Review", Object: "Note", Scope: "record", Placements: []string{"button"}}}
	if _, err := r.SaveAction(ctx, editor, "review", edit); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("saved without settings access", err)
	}
	r.publishAdminPolicy(t, "actions", `{"designer":{"read":{},"create":{},"update":{}}}`)
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	first, err := r.SaveAction(ctx, editor, "review", edit)
	if err != nil || first.Revision != 1 {
		t.Fatal(first, err)
	}
	first.Settings.Label = "Review now"
	saved, err := r.SaveAction(ctx, editor, "review", first.ActionEdit)
	if err != nil || saved.Revision != 2 || saved.Settings.Label != "Review now" {
		t.Fatal(saved, err)
	}
	if _, err := r.SaveAction(ctx, editor, "review", first.ActionEdit); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale revision", err)
	}
	global := wf.ActionEdit{Settings: wf.ActionSettings{Label: "Refresh", Scope: "global", Placements: []string{"button"}}}
	other, err := r.SaveAction(ctx, editor, "refresh", global)
	if err != nil {
		t.Fatal(err)
	}
	if page, err := r.ManagedActions(ctx, editor, "", 10); err != nil || len(page.Items) != 2 {
		t.Fatal(page, err)
	}
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	if page, err := r.ManagedActions(ctx, editor, "", 10); err != nil || len(page.Items) != 1 || page.Items[0].Key != "refresh" {
		t.Fatal(page, err)
	}
	if _, err := r.ManagedAction(ctx, editor, "review"); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("action exposed after losing object access", err)
	}
	saved.Settings, other.Settings = other.Settings, saved.Settings
	for _, action := range []wf.ManagedAction{saved, other} {
		if _, err := r.SaveAction(ctx, editor, action.Key, action.ActionEdit); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("object access not checked on both sides", action.Key, err)
		}
	}
}

func TestStandaloneActionUpgrade(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	db := &Service{sessionPool: f.pool}
	f.publish("process", `{"label":"Test","object":"Note","scope":"object","start":"end","nodes":{"end":{"kind":"end"}}}`)
	legacy, err := f.SaveAction(ctx, f.admin, "run", wf.ActionEdit{Process: "process", Settings: wf.ActionSettings{
		Label: "Run", Object: "Note", Scope: "record", Placements: []string{"button"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(ctx, "ALTER TABLE "+workflowActions+` DROP CONSTRAINT workflow_actions_target,
		ADD CHECK ((process IS NULL) <> (outgoing_id IS NULL))`); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, f.snapshot()); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("missing upgrade", err)
	}
	for range 2 {
		if err := db.PublishCatalog(ctx, f.snapshot(), false); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.VerifyCatalog(ctx, f.snapshot()); err != nil {
		t.Fatal(err)
	}
	if read, err := f.ManagedAction(ctx, f.admin, "run"); err != nil || read.Process != legacy.Process || read.Revision != legacy.Revision {
		t.Fatal(read, err)
	}
	edit := wf.ActionEdit{Settings: legacy.Settings}
	if _, err := f.SaveAction(ctx, f.admin, "standalone", edit); err != nil {
		t.Fatal(err)
	}
	edit.Revision = legacy.Revision
	if _, err := f.SaveAction(ctx, f.admin, "run", edit); !errors.Is(err, records.ErrConflict) {
		t.Fatal("removed a fixed target", err)
	}
	if _, err := f.SaveAction(ctx, f.admin, "standalone", legacy.ActionEdit); !errors.Is(err, records.ErrConflict) {
		t.Fatal("attached a target through the action API", err)
	}
}
