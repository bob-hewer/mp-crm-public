package postgres

import (
	"bytes"
	"errors"
	"net/http/httptest"
	"testing"
	"testing/fstest"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestWorkflowServiceFields(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{
 "score":{"type":"integer","settings":{"hidden":true,"workflowService":{"publishExternal":false}}},
 "apiScore":{"type":"integer","settings":{"hidden":true,"workflowService":{"publishExternal":true}}},
 "hidden":{"type":"integer","settings":{"hidden":true}}
 }}`)}})
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{t, r.RecordRepository, pool, p, q}
	row := fCreate(t, r, p, "Note", map[string]any{"name": "Sample"})
	f.publish("score", `{"label":"Score","object":"Note","scope":"record","placements":["button"],"start":"change",
 "nodes":{"change":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"context.id"},
 "version":{"ref":"context.version"},"values":{"score":{"literal":17}}}]}}}`)
	f.publish("publishScore", `{"label":"Public score","object":"Note","scope":"record","placements":["button"],"start":"load",
 "nodes":{"load":{"kind":"read","object":"Note","fields":["score"],"id":{"ref":"context.id"},"next":"change"},
 "change":{"kind":"command","commands":[{"op":"update","object":"Note","id":{"ref":"context.id"},
 "version":{"ref":"context.version"},"values":{"apiScore":{"ref":"load.score"}}}],"next":"done"},"done":{"kind":"end"}}}`)
	for _, key := range []string{"score", "publishScore"} {
		run, err := r.StartWorkflow(ctx, p, key, "run", wf.Input{ID: row.ID}, key)
		if err != nil {
			t.Fatal(key, err)
		}
		f.drain()
		if got := f.run(run.ID); got.Status != "completed" {
			t.Fatal(key, got)
		}
	}
	issued, err := r.service.Accounts().IssueRecordKey(ctx, p, "Service fields", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := r.service.Accounts().AuthenticateKey(ctx, issued.Token)
	if err != nil {
		t.Fatal(err)
	}
	human := discussionMember(t, r, p, "fields@example.com")
	role := fCreate(t, r, p, "Role", map[string]any{"key": "readNote", "name": "Note reader", "users": []any{map[string]any{"id": actor.SubjectID}, map[string]any{"id": human.SubjectID}}})
	policy := records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}, {RoleID: role.ID, Action: "read_feed", Scope: "all"},
	}}
	if err := r.publishACL(ctx, p, "Note", policy); err != nil {
		t.Fatal(err)
	}
	router := v1.NewRecordRouter(r.service.Accounts(), &recordhttp.Handler{Repository: r.RecordRepository, Snapshot: r.snapshot})
	discover := func(want bool) {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, "GET", "/openapi.json", nil)
		req.Header.Set("Authorization", "Bearer "+issued.Token)
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		body := res.Body.Bytes()
		if res.Code != 200 || bytes.Contains(body, []byte(`"score"`)) || bytes.Contains(body, []byte(`"apiScore"`)) || bytes.Contains(body, []byte(`"_service"`)) != want {
			t.Fatalf("service field metadata disclosure, status %d, want service group %v", res.Code, want)
		}
	}
	discover(true)
	editor, err := r.WorkflowFields(ctx, p, "Note")
	if err != nil || !editor.Add || len(editor.Fields) != 2 || !editor.Fields["score"].Update {
		t.Fatal("step fields", editor, err)
	}
	for _, user := range []iam.Principal{human, actor} {
		if _, err := r.WorkflowFields(ctx, user, "Note"); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("unprivileged service schema", err)
		}
	}
	for _, user := range []iam.Principal{p, human, actor} {
		view, err := r.RecordSchema(ctx, user, "Note")
		if err != nil {
			t.Fatal(err)
		}
		result, err := r.Get(ctx, user, "Note", row.ID)
		if err != nil || result.Version != 3 {
			t.Fatal(result, err)
		}
		if user.KeyID != "" {
			service, ok := result.Values["_service"].(map[string]any)
			if !ok || len(service) != 1 || service["apiScore"] != int64(17) {
				t.Fatal("unexpected external response", result)
			}
		} else if _, ok := result.Values["_service"]; ok {
			t.Fatal("browser received service fields", result)
		}
		for _, field := range []string{"score", "apiScore", "hidden"} {
			if _, ok := view.Fields[field]; ok {
				t.Fatal("editor", field)
			}
			if _, ok := result.Values[field]; ok {
				t.Fatal("record", field)
			}
			if _, err := r.Update(ctx, user, "Note", row.ID, records.Change{Version: 3, Values: map[string]any{field: 19}}); !errors.Is(err, records.ErrForbidden) {
				t.Fatal("direct write", field, err)
			}
			for _, query := range []records.Query{{Fields: []string{field}}, {Sort: []records.QuerySort{{Field: field}}}, {FilterText: field + " = 17"}} {
				if _, err := r.Query(ctx, user, "Note", query); !errors.Is(err, records.ErrInvalid) {
					t.Fatal("query", query, err)
				}
			}
			history, err := r.History(ctx, user, records.Ref{Object: "Note", ID: row.ID}, records.HistoryQuery{Field: field})
			if err != nil || len(history.Items) != 0 {
				t.Fatal("history", field, err, history)
			}
		}
	}

	policy.Grants[0].FieldAccess = map[string]metadata.AccessLevel{"apiScore": metadata.AccessNone}
	if err := r.publishACL(ctx, p, "Note", policy); err != nil {
		t.Fatal(err)
	}
	discover(false)
	restricted, err := r.Get(ctx, actor, "Note", row.ID)
	if _, exposed := restricted.Values["_service"]; err != nil || exposed {
		t.Fatal("denied field", err, restricted)
	}
}
