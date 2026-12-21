package recordhttp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type queryStore struct {
	records.Repository
	received records.Query
	search   records.Search
	calls    int
}

func (s *queryStore) Query(_ context.Context, _ iam.Principal, object string, q records.Query) (records.QueryPage, error) {
	s.calls++
	s.received = q
	total := int64(10)
	return records.QueryPage{Items: []records.Row{{ID: "a", Version: 1, Values: map[string]any{"name": "first\nline"}}}, NextCursor: "more", Total: &total}, nil
}

func (s *queryStore) Search(_ context.Context, _ iam.Principal, q records.Search) (records.SearchPage, error) {
	s.calls++
	s.search = q
	return records.SearchPage{}, nil
}

func TestPresentationRelatedFields(t *testing.T) {
	const path = "customer.name"
	query := map[string]any{"fields": []any{}, "relatedFields": []any{path}}
	board, err := decodeBoard(map[string]any{
		"object": "Order", "query": query, "groupBy": "phase", "columns": []any{map[string]any{"value": "new"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	pages, err := board.Pages()
	if err != nil || len(pages) != 1 || pages[0].Fields == nil || !slices.Equal(pages[0].RelatedFields, []string{path}) {
		t.Fatal("board projection", pages, err)
	}
	dataset, err := decodeDataset(map[string]any{"object": "Order", "kind": "records", "query": query})
	if err != nil || dataset.Query.Fields == nil || !slices.Equal(dataset.Query.RelatedFields, []string{path}) {
		t.Fatal("records projection", dataset, err)
	}
	related := map[string]any{"relatedFields": []any{path}}
	for _, invalid := range []map[string]any{
		{"object": "Order", "kind": "metric", "query": related, "measures": []any{map[string]any{"op": "count"}}},
		{"object": "Order", "kind": "activity", "query": related},
		{"object": "Order", "kind": "records", "query": map[string]any{"fields": []any{}, "relatedFields": []any{"name"}}},
	} {
		if _, err := decodeDataset(invalid); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("invalid projection accepted: %v", err)
		}
	}
	if _, err := decodeCalendar(map[string]any{
		"from": "2026-03-01", "to": "2026-03-02", "timeZone": "UTC",
		"sources": []any{map[string]any{"object": "Order", "startField": "day", "query": query}},
	}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("related display on calendar", err)
	}
}

func TestQueryStrictBody(t *testing.T) {
	store := new(queryStore)
	h := Handler{Repository: store}
	route, _ := Match("/records/Invoice/query")
	for _, body := range []string{
		`{"id":null}`, `{"id":"invalid"}`, `{"id":""}`,
		`{"relatedFields":null}`, `{"relatedFields":[1]}`, `{"relatedFields":["a"]}`, `{"relatedFields":["a.b","a.b"]}`,
		`{"relatedFields":["a.b.c.d"]}`, `{"relatedFields":["a.b:C"]}`, `{"relatedFields":["a.b"],"countOnly":true}`,
		`{"Sort":[]}`, `{"sort":[{"field":"name","Desc":true}]}`, `{"sort":[{"desc":true}]}`,
		`{"filter":{"op":"eq","op":"ne"}}`, `{"filter":null}`, `{"fields":[null]}`, `{"limit":0}`, `{"limit":201}`,
		`{"includeAvatar":null}`, `{"includeCover":"true"}`, `{"includeAvatar":1}`, `{"includeCover":null}`,
		`{"includeTotal":1}`, `{"countOnly":null}`, `{"offset":2}`, `{}{}`,
	} {
		r := httptest.NewRequest("POST", "/records/Invoice/query", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if _, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %s: %v", body, err)
		}
	}
	if store.calls != 0 {
		t.Fatal(store.calls)
	}
	id := records.NewID()
	q, err := DecodeRecordQuery(map[string]any{"id": id, "fields": []any{"name"}})
	if err != nil || q.ID != id || len(q.Fields) != 1 || q.Fields[0] != "name" {
		t.Fatal("lost the record ID or projection", q, err)
	}
}

func TestImageProjectionOptions(t *testing.T) {
	for _, path := range []string{"/records/Invoice/query", "/search"} {
		store := new(queryStore)
		h := Handler{Repository: store}
		body := `{"search":"term","includeAvatar":false,"includeCover":true}`
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		route, _ := Match(path)
		if _, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route); err != nil {
			t.Errorf("%s image projection: %v", path, err)
			continue
		}
		avatar, cover := store.received.IncludeAvatar, store.received.IncludeCover
		if path == "/search" {
			avatar, cover = store.search.IncludeAvatar, store.search.IncludeCover
		}
		if avatar == nil || *avatar || !cover {
			t.Errorf("%s lost explicit image options", path)
		}
	}
}

type listStore struct {
	records.Repository
	records.TrashRepository
	records.ConflictRepository
	page records.ListOptions
}

func (s *listStore) List(_ context.Context, _ iam.Principal, _ string, page records.ListOptions) ([]records.Row, error) {
	s.page = page
	return []records.Row{}, nil
}

func (s *listStore) ListTrash(_ context.Context, _ iam.Principal, _ string, page records.ListOptions) ([]records.TrashedRow, error) {
	s.page = page
	return []records.TrashedRow{}, nil
}

func (s *listStore) ListConflicts(_ context.Context, _ iam.Principal, _ string, _ bool, limit, offset int) ([]records.UpsertConflict, error) {
	s.page = records.ListOptions{Limit: limit, Offset: offset}
	return []records.UpsertConflict{}, nil
}

func TestRecordPagination(t *testing.T) {
	for _, path := range []string{"/records/Invoice", "/records/Invoice/trash", "/records/Invoice/conflicts"} {
		route, _ := Match(path)
		store := new(listStore)
		h := Handler{Repository: store}
		call := func(query string) error {
			r := httptest.NewRequest("GET", path+"?"+query, nil)
			_, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route)
			return err
		}
		if err := call("limit=200&offset=2147483647"); err != nil || store.page.Limit != 200 || store.page.Offset != 2147483647 {
			t.Fatalf("%s maximum page: %+v %v", path, store.page, err)
		}
		for _, query := range []string{"limit=0", "limit=201", "limit=01", "limit=1&limit=2", "limit=4294967297", "offset=-1", "offset=2147483648", "offset=9223372036854775808"} {
			if err := call(query); !errors.Is(err, records.ErrInvalid) {
				t.Errorf("%s accepted %s: %v", path, query, err)
			}
		}
	}
}

func TestListImageProjection(t *testing.T) {
	for _, path := range []string{"/records/Invoice", "/records/Invoice/trash"} {
		route, _ := Match(path)
		store := new(listStore)
		h := Handler{Repository: store}
		call := func(query string) error {
			req := httptest.NewRequest("GET", path+"?"+query, nil)
			_, err := h.Execute(httptest.NewRecorder(), req, iam.Principal{}, route)
			return err
		}
		if err := call(""); err != nil || store.page != (records.ListOptions{Limit: records.DefaultPageSize}) {
			t.Fatalf("%s defaults: %+v %v", path, store.page, err)
		}
		for _, invalid := range []string{"includeAvatar=", "includeCover=1", "includeAvatar=True", "includeCover=true&includeCover=false", "includeAvatar=null"} {
			if err := call(invalid); !errors.Is(err, records.ErrInvalid) {
				t.Errorf("%s accepted %s: %v", path, invalid, err)
			}
		}
		err := call("limit=5&offset=2&includeAvatar=false&includeCover=true")
		if err != nil || store.page.Limit != 5 || store.page.Offset != 2 || store.page.IncludeAvatar == nil || *store.page.IncludeAvatar || !store.page.IncludeCover {
			t.Errorf("%s explicit image options: %+v %v", path, store.page, err)
		}
	}
}

func TestQueryNDJSON(t *testing.T) {
	store := new(queryStore)
	h := Handler{Repository: store}
	body := `{"filter":{"field":"balance","op":"eq","value":"1.00"},"sort":[{"field":"name","desc":true}],"fields":["name"],"includeTotal":true,"limit":1}`
	r := httptest.NewRequest("POST", "/records/Invoice/query", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/x-ndjson")
	route, _ := Match(r.URL.Path)
	w := httptest.NewRecorder()
	result, err := h.Execute(w, r, iam.Principal{}, route)
	if err != nil || !result.WriteStream(w, r) || w.Code != 200 || w.Header().Get("Content-Type") != "application/x-ndjson" {
		t.Fatal(err, w.Header(), w.Body.String())
	}
	if store.calls != 1 || !store.received.IncludeTotal || store.received.Limit != 1 || len(store.received.Sort) != 1 || !store.received.Sort[0].Desc || len(store.received.Fields) != 1 || len(store.received.Filter) == 0 {
		t.Fatal(store.received)
	}
	lines := strings.Split(strings.TrimSpace(w.Body.String()), "\n")
	if len(lines) != 2 {
		t.Fatal(lines)
	}
	var row struct {
		Type string
		Item records.Row
	}
	var done struct {
		Type, NextCursor string
		Total            int64
	}
	if json.Unmarshal([]byte(lines[0]), &row) != nil || row.Type != "item" || row.Item.Values["name"] != "first\nline" || json.Unmarshal([]byte(lines[1]), &done) != nil || done.Type != "end" || done.NextCursor != "more" || done.Total != 10 {
		t.Fatal(lines)
	}
}

func TestQueryStreamIncompletePage(t *testing.T) {
	r := httptest.NewRequest("POST", "/records/Invoice/query", nil)
	r.Header.Set("Accept", "application/x-ndjson")
	result := Result{200, records.QueryPage{Items: []records.Row{{Values: map[string]any{"invalid": make(chan bool)}}}, NextCursor: "more"}}
	w := httptest.NewRecorder()
	if !result.WriteStream(w, r) || strings.TrimSpace(w.Body.String()) != `{"code":"QUERY_STREAM_FAILED","type":"error"}` {
		t.Fatal(w.Body.String())
	}
	ctx, cancel := context.WithCancel(r.Context())
	cancel()
	w = httptest.NewRecorder()
	if !result.WriteStream(w, r.WithContext(ctx)) || w.Body.Len() != 0 {
		t.Fatal(w.Body.String())
	}
}

func TestQueryProjectionAndSearchBoundaries(t *testing.T) {
	for _, tc := range []struct {
		path, body string
		status     int
	}{
		{"/records/Invoice/query", "{}", 200},
		{"/records/Invoice/query", `{"fields":[]}`, 200},
		{"/records/Invoice/query?limit=20", "{}", 400},
		{"/search", `{"search":"  "}`, 400},
		{"/search", `{"search":"x","includeAvatar":null}`, 400},
		{"/search", `{"search":"x","includeCover":1}`, 400},
		{"/search", `{"search":"term","fields":[]}`, 400},
		{"/search", `{"search":"term","relatedFields":["a.b"]}`, 400},
		{"/search", `{"search":"term","search":"again"}`, 400},
		{"/search", `{"search":"term","cursor":"x"}`, 400},
		{"/search", `{"search":"term","group":"settings"}`, 400},
		{"/search", `{"search":"term","offset":0}`, 400},
		{"/search", `{"search":"term","group":"records","offset":-1}`, 400},
		{"/search", `{"search":"term","group":"records","offset":"1"}`, 400},
		{"/search", `{"search":"term","group":"records","offset":2147483648}`, 400},
		{"/search", `{"search":"term","group":"records","object":"Task"}`, 400},
		{"/search", `{"search":"term","group":"tasks","object":"Team"}`, 400},
		{"/search", `{"search":"term","group":"snapshot","includeAvatar":false,"offset":0}`, 400},
		{"/search", `{"search":"term","group":"snapshot","includeAvatar":false,"limit":50}`, 400},
		{"/search", `{"search":"term","group":"snapshot","includeAvatar":false,"object":"Team"}`, 400},
		{"/search", `{"tag":"green","group":"snapshot","includeAvatar":false,"cursor":"x"}`, 400},
		{"/search", `{"tag":"green","group":"snapshot","includeAvatar":false,"includeCover":true}`, 400},
		{"/search", `{"tag":"green","group":"snapshot","includeAvatar":true}`, 400},
		{"/search", `{"tag":"green","group":"records","cursor":"x"}`, 400},
		{"/search", `{"search":"term","tag":"green"}`, 400},
		{"/search", `{"tag":null}`, 400},
		{"/search", `{"tag":"invalid label"}`, 400},
		{"/search", `{"tag":"green","cursor":""}`, 400},
		{"/search", `{"tag":"green","fields":[]}`, 400},
		{"/records/Invoice/query", `{"tag":"green"}`, 400},
	} {
		store := new(queryStore)
		h := Handler{Repository: store}
		r := httptest.NewRequest("POST", tc.path, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", "application/json")
		route, _ := Match(r.URL.Path)
		result, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{}, route)
		if err != nil {
			if Failure(err).Status != tc.status || store.calls != 0 {
				t.Fatal(tc, err)
			}
		} else if tc.status != result.Status || store.calls != 1 || (store.received.Fields == nil) != (tc.body == "{}") {
			t.Fatal(tc, result)
		}
	}
	if problem := Failure(records.ErrQueryTooLarge); problem.Status != 413 || problem.Code != "QUERY_ROW_TOO_LARGE" {
		t.Fatal(problem)
	}
}

func TestSearchSnapshotRejectsOversizeBeforeSpooling(t *testing.T) {
	s := searchSnapshot{size: maxSearchSnapshotBytes}
	s.buffer.WriteByte('}')
	if err := s.flush(); !errors.Is(err, records.ErrQueryTooLarge) || s.file != nil {
		t.Fatal("oversize search must abort before writing", err)
	}
}

func TestSearchTagByKeyOrName(t *testing.T) {
	store := new(queryStore)
	h := Handler{Repository: store}
	route, _ := Match("/search")
	search := func(p iam.Principal, name string) error {
		body := `{"tag":"` + name + `","limit":200,"cursor":"continue","includeAvatar":false,"includeCover":false}`
		r := httptest.NewRequest("POST", "/search", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		_, err := h.Execute(httptest.NewRecorder(), r, p, route)
		return err
	}
	key := iam.Principal{KeyID: "integration"}
	if err := search(key, "  "); !errors.Is(err, records.ErrInvalid) || store.calls != 0 {
		t.Fatal("accepted a blank tag name", err)
	}
	if err := search(key, "Важный клиент"); err != nil || store.search.Tag != "Важный клиент" {
		t.Fatal(store.search, err)
	}
	if err := search(iam.Principal{SubjectID: "reader"}, "blue-green"); err != nil {
		t.Fatal(err)
	}
	q := store.search
	if q.Tag != "blue-green" || q.Cursor != "continue" || q.Search != "" || q.Limit != 200 || q.IncludeAvatar == nil || *q.IncludeAvatar || q.IncludeCover {
		t.Fatal(q)
	}
}

type queryDraftStore struct {
	DraftService
	view  records.DraftView
	actor iam.Principal
	ref   records.Ref
}

func (d *queryDraftStore) QueryInput(_ context.Context, p iam.Principal, ref records.Ref) (records.DraftView, error) {
	d.actor, d.ref = p, ref
	return d.view, nil
}

func TestQuerySourceRequiresTrustedDraft(t *testing.T) {
	const id = "439d64f1-2432-4453-a3ba-911d5c9ca0cc"
	store := new(queryStore)
	drafts := &queryDraftStore{view: records.DraftView{ID: id, Revision: 3, Values: map[string]any{"name": "from draft"}}}
	h := Handler{Repository: store, Drafts: drafts}
	route, _ := Match("/records/Invoice/query")
	const source = `{"object":"Contact","id":"` + id + `"`
	query := func(ref string, want error) {
		t.Helper()
		r := httptest.NewRequest("POST", "/records/Invoice/query", strings.NewReader(`{"source":`+ref+`,"filter":{"field":"name","op":"eq","value":{"source":"name"}}}`))
		r.Header.Set("Content-Type", "application/json")
		_, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{SubjectID: "owner"}, route)
		if !errors.Is(err, want) {
			t.Fatalf("source %s: got %v, want %v", ref, err, want)
		}
	}
	for _, ref := range []string{"null", "{}", `{"object":"Contact","id":"bad"}`, source + `,"values":{}}`, source + `,"draft":{}}`, source + `,"draftRevision":0}`, source + `,"draftRevision":"3"}`, source + `,"draftRevision":3,"values":{}}`} {
		query(ref, records.ErrInvalid)
	}
	query(source+"}", nil)
	if store.received.Source == nil || store.received.Source.Draft != nil || drafts.ref.ID != "" {
		t.Fatal(store.received)
	}
	query(source+`,"draftRevision":2}`, records.ErrVersionConflict)
	query(source+`,"draftRevision":3}`, nil)
	if store.calls != 2 || drafts.actor.SubjectID != "owner" || drafts.ref.Object != "Contact" || drafts.ref.ID != id || store.received.Source.Draft == nil || store.received.Source.Draft.Values["name"] != "from draft" {
		t.Fatal(store.received)
	}
	drafts.view.Conflicts = []records.DraftVersionConflict{{ID: id}}
	query(source+`,"draftRevision":3}`, records.ErrVersionConflict)
	if store.calls != 2 {
		t.Fatal(store.calls)
	}
}

func TestCandidateQueryRequiresSourceAndField(t *testing.T) {
	for _, in := range []map[string]any{
		{"candidateField": "owner"},
		{"candidateField": "x.y", "source": map[string]any{"object": "Deal", "id": "7fe7314b-e496-45d2-8b2f-b60e445db0d1"}},
	} {
		if _, err := decodeQuery(in, false); err == nil {
			t.Fatalf("invalid picker context accepted: %v", in)
		}
	}
	query, err := decodeQuery(map[string]any{
		"candidateField": "owner", "source": map[string]any{"object": "Deal", "id": "7fe7314b-e496-45d2-8b2f-b60e445db0d1"},
		"includeAvatar": false, "includeCover": true,
	}, false)
	if err != nil || query.IncludeAvatar == nil || *query.IncludeAvatar || !query.IncludeCover {
		t.Errorf("picker lost image options: %+v %v", query, err)
	}
	if _, ok := Match("/records/Deal/schema"); !ok {
		t.Fatal("missing record schema")
	}
}

func TestTaskBoardPlacementQuery(t *testing.T) {
	const id = "439d64f1-2432-4453-a3ba-911d5c9ca0cc"
	store := new(queryStore)
	drafts := &queryDraftStore{view: records.DraftView{ID: id, Revision: 3}}
	h := Handler{Repository: store, Drafts: drafts}
	query := func(key, target, owner, field, patch, revision string, want error) {
		t.Helper()
		path := "/records/" + target + "/query"
		route, _ := Match(path)
		body := `{"candidateField":"` + field + `","source":{"object":"` + owner + `","id":"` + id + `","taskPlacement":` + patch + revision + `}}`
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		_, err := h.Execute(httptest.NewRecorder(), r, iam.Principal{SubjectID: "owner", KeyID: key}, route)
		if !errors.Is(err, want) {
			t.Fatalf("%s: got %v, want %v", body, err, want)
		}
	}
	const changes = `{"listId":"` + id + `","parentTaskId":null,"taskTypeId":null}`
	const ctx = `{"taskContext":{"object":"Deal","id":"` + id + `"}}`
	query("", "TaskBoard", "Task", "board", changes, "", nil)
	if patch := store.received.Source.TaskPlacement; len(patch) != 3 || patch["listId"] != id || patch["parentTaskId"] != nil {
		t.Fatal("lost placement changes", patch)
	}
	query("", "TaskBoard", "Task", "board", ctx, `,"draftRevision":3`, nil)
	query("", "User", "Task", "assignee", changes, "", nil)
	query("", "User", "Task", "assignee", ctx, `,"draftRevision":3`, nil)
	query("key", "User", "Task", "assignee", changes, "", records.ErrInvalid)
	query("", "User", "Task", "createdBy", changes, "", records.ErrInvalid)
	query("", "TaskBoard", "Task", "board", changes, `,"draftRevision":2`, records.ErrVersionConflict)
	query("key", "TaskBoard", "Task", "board", changes, "", records.ErrInvalid)
	query("", "TaskList", "Task", "board", changes, "", records.ErrInvalid)
	query("", "TaskBoard", "TaskType", "board", changes, "", records.ErrInvalid)
	query("", "TaskBoard", "Task", "list", changes, "", records.ErrInvalid)
	for _, patch := range []string{"{}", "null", ctx, `{"boardId":null}`, `{"listId":""}`, `{"parentTaskId":4}`, `{"status":"open"}`} {
		query("", "TaskBoard", "Task", "board", patch, "", records.ErrInvalid)
	}
	query("", "TaskBoard", "Task", "board", `{"listId":null,`+ctx[1:], `,"draftRevision":3`, records.ErrInvalid)
	if store.calls != 4 {
		t.Fatal("invalid source reached the repository", store.calls)
	}
}

func TestRootRecordCommands(t *testing.T) {
	ids, items := make([]any, 201), make([]any, 201)
	for i := range ids {
		ids[i] = records.NewID()
		items[i] = map[string]any{"id": ids[i], "version": json.Number("1")}
	}
	for _, n := range []int{200, 201} {
		if _, ok := recordIDs(ids[:n]); ok != (n == 200) {
			t.Errorf("capabilities %d: %v", n, ok)
		}
		if _, err := decodeSelection(map[string]any{"exclude": ids[:n]}); (err == nil) != (n == 200) {
			t.Errorf("exclude %d: %v", n, err)
		}
		for _, mode := range []string{"atomic", "chunked"} {
			_, err := decodeBatch(map[string]any{"mode": mode, "action": "delete", "items": items[:n]})
			if (err == nil) != (n == 200) {
				t.Errorf("%s %d: %v", mode, n, err)
			}
		}
	}
}

type deferredBatchProbe struct {
	records.Repository
	fingerprints [][32]byte
}

func (s *deferredBatchProbe) Replay(_ context.Context, _ iam.Principal, c records.ReplayCommand, _ records.Mutation) (records.MutationResponse, error) {
	s.fingerprints = append(s.fingerprints, c.Fingerprint)
	return records.MutationResponse{Status: 201}, nil
}

func TestDeferredRecordUpdate(t *testing.T) {
	row := map[string]any{"id": records.NewID(), "version": json.Number("1")}
	m := map[string]any{"mode": "chunked", "action": "update", "items": []any{row}, "values": map[string]any{"name": "new"}}
	probe := new(deferredBatchProbe)
	h := Handler{Repository: probe}
	run := func(p iam.Principal) error {
		_, err := h.applyOperation(httptest.NewRequest("POST", "/records/Note/bulk", nil), p, Route{operation: "bulk", Object: "Note"}, []string{"same"}, m)
		return err
	}
	for _, instant := range []any{nil, "", "2026-04-04T12:15:00", "0001-01-01T00:00:00Z"} {
		m["runAt"] = instant
		if !errors.Is(run(iam.Principal{}), records.ErrInvalid) {
			t.Fatal("invalid scheduled time", instant)
		}
	}
	m["runAt"] = "2026-04-04T12:15:00Z"
	if !errors.Is(run(iam.Principal{KeyID: records.NewID()}), records.ErrInvalid) {
		t.Fatal("browser-only option accepted by an integration")
	}
	m["mode"] = "atomic"
	if !errors.Is(run(iam.Principal{}), records.ErrInvalid) {
		t.Fatal("deferred atomic mutation")
	}
	m["mode"] = "chunked"
	for _, instant := range []string{"2026-04-04T12:15:00Z", "2026-04-04T12:15:00Z", "2026-04-04T12:15:01Z"} {
		m["runAt"] = instant
		if err := run(iam.Principal{}); err != nil {
			t.Fatal(err)
		}
	}
	if got := probe.fingerprints; len(got) != 3 || got[0] != got[1] || got[1] == got[2] {
		t.Fatal("runAt missing from replay fingerprint")
	}
}
