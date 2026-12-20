package postgres

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"
	"testing/fstest"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestOpenAPIDiscoveryRechecksOwnerGrants(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Invoice.json":    {Data: []byte(`{"fields":{"internalNote":{"type":"short_text"},"org":{"type":"relation"}},"relations":{"org":{"targets":["PrivateOrg"]}}}`)},
		"definition/objects/PrivateOrg.json": {Data: []byte(`{}`)},
	})
	accounts := r.service.Accounts()
	issue := func(name string, scopes ...string) iam.RecordKeyGrant {
		t.Helper()
		key, err := accounts.IssueRecordKey(ctx, admin, name, scopes)
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	reader := issue("Reader", iam.RecordReadScope, iam.RecordWriteScope)
	editor := issue("Editor", iam.RecordReadScope, iam.RecordWriteScope)
	manager := issue("File manager", storage.KeyScope(storage.Files, "read"), storage.KeyScope(storage.Backups, "write"))
	role := func(name string, key iam.RecordKeyGrant) string {
		t.Helper()
		return fCreate(t, r, admin, "Role", map[string]any{"name": name, "key": name, "users": []any{map[string]any{"id": key.UserID}}}).ID
	}
	view, full := role("invoice_viewer", reader), role("invoice_editor", editor)
	publish := func(object string, grants ...records.RoleGrant) {
		t.Helper()
		if err := r.publishACL(ctx, admin, object, records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	restricted := records.RoleGrant{RoleID: view, Action: "read", Scope: "all", Fields: []string{"name", "org"}}
	publish("PrivateOrg", records.RoleGrant{RoleID: full, Action: "read", Scope: "all"})
	publish("Invoice", restricted, records.RoleGrant{RoleID: full, Action: "read", Scope: "all"},
		records.RoleGrant{RoleID: full, Action: "read_feed", Scope: "all"},
		records.RoleGrant{RoleID: full, Action: "comment", Scope: "own"},
		records.RoleGrant{RoleID: full, Action: "update", Scope: "all", Fields: []string{"internalNote"}})

	h := v1.NewRecordRouter(accounts, &recordhttp.Handler{Repository: r.RecordRepository, Snapshot: r.snapshot})
	flow := workflowFixture{T: t, RecordRepository: r.RecordRepository, admin: admin}
	flow.publish("summarize", `{"label":"Summarize","scope":"object","object":"Invoice","placements":["api"],"parameters":{
		"note":{"kind":"text","component":"email","label":"Human-only prompt"},
		"lines":{"kind":"json[]","columns":{"org":{"kind":"uuid","target":"PrivateOrg","label":"Internal caption"},"tier":{"kind":"text","options":["tierA","tierB"]}}}},
		"start":"done","nodes":{"done":{"kind":"end","result":{"literal":"Private result"}}}}`)
	catalog, err := r.SaveTagCatalog(ctx, admin, records.TagCatalog{Items: []records.TagOption{{Label: "В работе", Color: "blue", Active: true}}})
	if err != nil || len(catalog.Items) != 1 || catalog.Items[0].Key == "" {
		t.Fatal("seed tag catalog", err)
	}
	checkTags := func(key iam.RecordKeyGrant, allowed bool) {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, "GET", "/tags", nil)
		req.Header.Set("Authorization", "Bearer "+key.Token)
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		if allowed {
			if res.Code != 200 || !bytes.Contains(res.Body.Bytes(), []byte("В работе")) || bytes.Contains(res.Body.Bytes(), []byte(catalog.Items[0].Key)) {
				t.Fatal("tag catalog must expose names", res.Code, res.Body.String())
			}
		} else if res.Code != 403 || bytes.Contains(res.Body.Bytes(), []byte("В работе")) {
			t.Fatal("unexpected catalog access", res.Code, res.Body.String())
		}
	}
	get := func(key iam.RecordKeyGrant, status int) []byte {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, "GET", "/openapi.json", nil)
		req.Header.Set("Authorization", "Bearer "+key.Token)
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		if res.Code != status || res.Header().Get("Cache-Control") != "no-store" || res.Header().Get("Vary") != "Authorization" || !json.Valid(res.Body.Bytes()) {
			t.Fatalf("discovery status %d, headers %v", res.Code, res.Header())
		}
		return res.Body.Bytes()
	}
	check := func(key iam.RecordKeyGrant, privileged bool) {
		t.Helper()
		body := get(key, 200)
		if !bytes.Contains(body, []byte("RecordValues_Invoice")) {
			t.Fatal("Invoice read schema missing")
		}
		for _, marker := range []string{"/api/v1/actions/summarize/preview", `"format":"email"`, `"enum":["tierA","tierB"]`} {
			if !bytes.Contains(body, []byte(marker)) {
				t.Errorf("missing workflow schema %s", marker)
			}
		}
		if bytes.Contains(body, []byte(`"x-mpcrm-targets":["PrivateOrg"]`)) != privileged ||
			bytes.Contains(body, []byte("Human-only prompt")) || bytes.Contains(body, []byte("Internal caption")) {
			t.Error("workflow parameters exposed hidden targets or captions")
		}
		checkTags(key, privileged)
		for _, s := range []string{
			"PrivateOrg", "internalNote", "orgId", "UpdateRecordValues_Invoice", "updateRecord_Invoice",
			"listRecordComments_Invoice", "postRecordComment_Invoice", "/api/v1/tags", "PublicTagSearch", "PublicTagField",
		} {
			if bytes.Contains(body, []byte(s)) != privileged {
				t.Errorf("visibility mismatch for %s (privileged %t)", s, privileged)
			}
		}
		for _, s := range []string{"invoice_viewer", "invoice_editor", view, full, key.ID, key.UserID, key.Token, "/api/v1/storage/"} {
			if bytes.Contains(body, []byte(s)) {
				t.Error("exposed role, key data or ungranted file route")
			}
		}
	}
	// The catalog revision and key scopes are identical across both owners.
	check(editor, true)
	check(reader, false)
	check(editor, true)
	principal, err := accounts.AuthenticateKey(ctx, editor.Token)
	if err != nil {
		t.Fatal(err)
	}
	actions, err := r.WorkflowActions(ctx, principal)
	if err != nil || len(actions) != 1 || !actions[0].Parameters["lines"].Equal(workflows.Parameter{Kind: "json[]"}) || !actions[0].Parameters["note"].Equal(workflows.Parameter{Kind: "text"}) {
		t.Fatal("unexpected integration action summary", actions, err)
	}
	flow.queue, err = r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	receipt, err := r.StartWorkflow(ctx, principal, "summarize", "run", workflows.Input{}, "apiSummary")
	if err != nil {
		t.Fatal(err)
	}
	flow.drain()
	req := httptest.NewRequestWithContext(ctx, "GET", "/workflow-runs/"+receipt.ID, nil)
	req.Header.Set("Authorization", "Bearer "+editor.Token)
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != 200 || !bytes.Contains(res.Body.Bytes(), []byte(`"status":"completed"`)) || bytes.Contains(res.Body.Bytes(), []byte(`"result"`)) || bytes.Contains(res.Body.Bytes(), []byte("Private result")) {
		t.Fatal("unexpected integration run response", res.Code, res.Body.String())
	}
	publish("Invoice", restricted, records.RoleGrant{RoleID: full, Action: "read", Scope: "all", Fields: []string{"name"}})
	publish("PrivateOrg", records.RoleGrant{RoleID: view, Action: "read", Scope: "all"})
	check(editor, false)
	checkTags(reader, true)
	get(manager, 403)
	general, err := r.Get(ctx, admin, "Role", metadata.GeneralRoleID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.ChangeLink(ctx, admin, "Role", general.ID, "users", records.Ref{Object: "User", ID: manager.UserID}, true, general.Version); err != nil {
		t.Fatal(err)
	}
	body := get(manager, 200)
	checkTags(manager, false)
	if !bytes.Contains(body, []byte("/api/v1/storage/files/{id}")) {
		t.Fatal("file read grant missing from storage-only projection")
	}
	for _, s := range []string{"RecordValues_Invoice", "/api/v1/records", "/api/v1/actions", "/api/v1/tags", "/api/v1/storage/backups", "uploadFile", "x-mpcrm-revision"} {
		if bytes.Contains(body, []byte(s)) {
			t.Errorf("unexpected %s in storage-only document", s)
		}
	}
}
