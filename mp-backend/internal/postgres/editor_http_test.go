package postgres

import (
	"encoding/json"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func editorRequest(t *testing.T, repo *RecordRepository, p iam.Principal, method, path, body, etag string, replay ...string) (int, string, string) {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	if len(replay) > 0 {
		r.Header.Set("Idempotency-Key", replay[0])
	}
	if etag != "" {
		r.Header.Set("If-None-Match", etag)
	}
	route, ok := recordhttp.Match(r.URL.Path)
	if !ok {
		t.Fatalf("unrecognized editor request %s", path)
	}
	w := httptest.NewRecorder()
	h := &recordhttp.Handler{Repository: repo, Snapshot: repo.snapshot}
	result, err := h.Execute(w, r, p, route)
	if err != nil {
		problem := recordhttp.Failure(err)
		data, _ := json.Marshal(problem)
		return problem.Status, string(data), ""
	}
	data, err := json.Marshal(result.Body)
	if err != nil {
		t.Fatal(err)
	}
	return result.Status, string(data), w.Header().Get("ETag")
}

func TestEditorLayoutNarrowReadAndRevocation(t *testing.T) {
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"paid":{"type":"boolean","settings":{"presentation":{"detail":false}}},"amount":{"type":"integer","settings":{"rules":{"required":[{"field":"paid","op":"eq","value":true}]}}},"expensive":{"type":"long_text"}}}`)}})
	path := "/records/Batch/layouts/detail"
	input := `{"version":0,"revision":"` + repo.snapshot().Digest() + `","fields":["amount"],"content":{"any":["format",7]}}`
	status, body, _ := editorRequest(t, repo.RecordRepository, admin, "PUT", path, input, "")
	if status != 200 {
		t.Fatal(status, body)
	}
	if status, _, _ := editorRequest(t, repo.RecordRepository, admin, "PUT", path, input, ""); status != 409 {
		t.Fatal(status)
	}
	status, body, tag := editorRequest(t, repo.RecordRepository, admin, "GET", path, "", "")
	if status != 200 || tag == "" || !strings.Contains(body, "format") || !strings.Contains(body, `"paid":{`) || strings.Contains(body, "expensive") {
		t.Fatal(status, tag, body)
	}
	if status, _, _ := editorRequest(t, repo.RecordRepository, admin, "GET", path, "", tag); status != 304 {
		t.Fatal(status)
	}
	var page records.EditorPage
	if err := json.Unmarshal([]byte(body), &page); err != nil || page.Layout == nil {
		t.Fatal(body, err)
	}
	update := *page.Layout
	update.Content = json.RawMessage(`{"updated":true}`)
	raw, _ := json.Marshal(update)
	status, body, _ = editorRequest(t, repo.RecordRepository, admin, "PUT", path, string(raw), "")
	if status != 200 {
		t.Fatal(status, body)
	}
	status, body, newTag := editorRequest(t, repo.RecordRepository, admin, "GET", path, "", tag)
	if status != 200 || tag == newTag || !strings.Contains(body, "updated") {
		t.Fatal(status, body)
	}
	tag = newTag
	actor := discussionMember(t, repo, admin, "review@example.com")
	role := fCreate(t, repo.RecordRepository, admin, "Role", map[string]any{"key": "reader", "name": "Reader", "users": []any{map[string]any{"id": actor.SubjectID}}}).ID
	if err := repo.publishACL(t.Context(), admin, "Batch", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role, Action: "read", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	status, _, tag = editorRequest(t, repo.RecordRepository, actor, "GET", path, "", tag)
	if status != 200 || tag == "" {
		t.Fatal(status)
	}
	if err := repo.publishACL(t.Context(), admin, "Batch", records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role, Action: "read", Scope: "all", Fields: []string{"name"}}}}); err != nil {
		t.Fatal(err)
	}
	status, body, _ = editorRequest(t, repo.RecordRepository, actor, "GET", path, "", tag)
	if status != 404 || strings.Contains(body, "amount") || strings.Contains(body, "format") {
		t.Fatal(status, body)
	}
	status, body, _ = editorRequest(t, repo.RecordRepository, actor, "GET", "/records/Batch/schema?fields=name,amount", "", "")
	if status != 200 || strings.Contains(body, "amount") || !strings.Contains(body, `"name":{`) || strings.Contains(body, "createdAt") {
		t.Fatal(status, body)
	}
	if status, _, _ := editorRequest(t, repo.RecordRepository, admin, "DELETE", path+"?version="+strconv.FormatInt(update.Version, 10), "", ""); status != 409 {
		t.Fatalf("stale delete %d", status)
	}
	status, body, _ = editorRequest(t, repo.RecordRepository, admin, "GET", path, "", "")
	if status != 200 || json.Unmarshal([]byte(body), &page) != nil || page.Layout == nil {
		t.Fatal(status, body)
	}
	if status, _, _ := editorRequest(t, repo.RecordRepository, admin, "DELETE", path+"?version="+strconv.FormatInt(page.Layout.Version, 10), "", ""); status != 204 {
		t.Fatalf("delete %d", status)
	}
	if status, _, _ := editorRequest(t, repo.RecordRepository, admin, "GET", path, "", tag); status != 404 {
		t.Fatalf("deleted layout %d", status)
	}
}

func TestEditorDeltaAndValidationDoNotChangeTheRecord(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"markers":{"type":"relation_many"},"closed":{"type":"boolean"},"reason":{"type":"short_text","settings":{"rules":{"required":[{"field":"closed","op":"eq","value":true}]}}}},"relations":{"markers":{"targets":["Tag"]}}}`)}, "definition/objects/Tag.json": {Data: []byte(`{"fields":{"title":{"type":"short_text"}}}`)}})
	a := fCreate(t, repo, p, "Tag", map[string]any{"name": "old"})
	b := fCreate(t, repo, p, "Tag", map[string]any{"name": "new"})
	root := fCreate(t, repo, p, "Batch", map[string]any{"name": "root", "markers": []any{map[string]any{"id": a.ID}}})
	base := "/records/Batch/" + root.ID
	status, body, _ := editorRequest(t, repo, p, "POST", base+"/validate", `{"version":1,"values":{"closed":true}}`, "")
	if status != 400 || !strings.Contains(body, "required") {
		t.Fatal(status, body)
	}
	status, body, _ = editorRequest(t, repo, p, "POST", base+"/validate", `{"version":1,"values":{"closed":true,"reason":"ok"}}`, "")
	if status != 200 || !strings.Contains(body, `"required":true`) {
		t.Fatal(status, body)
	}
	delta := `{"version":1,"remove":[{"object":"Tag","id":"` + a.ID + `"}],"add":[{"object":"Tag","id":"` + b.ID + `"}]}`
	path := base + "/relations/markers"
	status, body, _ = editorRequest(t, repo, p, "POST", path+"/validate", delta, "")
	if status != 200 {
		t.Fatal(status, body)
	}
	row, err := repo.Get(ctx, p, "Batch", root.ID)
	if err != nil || row.Version != root.Version || row.Values["closed"] != nil {
		t.Fatal(row, err)
	}
	status, body, _ = editorRequest(t, repo, p, "POST", path+"/delta", delta, "", "editor-delta")
	if status != 200 || strings.Contains(body, a.ID) || !strings.Contains(body, b.ID) {
		t.Fatal(status, body)
	}
	if replayStatus, replayBody, _ := editorRequest(t, repo, p, "POST", path+"/delta", delta, "", "editor-delta"); replayStatus != status || replayBody != body {
		t.Fatalf("replayed delta returned %d %s, expected %d %s", replayStatus, replayBody, status, body)
	}
	if status, _, _ := editorRequest(t, repo, p, "POST", path+"/delta", delta, ""); status != 409 {
		t.Fatal(status)
	}
}
