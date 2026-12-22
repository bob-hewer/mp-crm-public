package postgres

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/api/v1"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestSavedViewTagNames(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{}`)}})
	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "View reader", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": key.UserID}},
	})
	grant := func(fields ...string) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Deal", records.ObjectACL{Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all", Fields: fields},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	tags, err := repo.SaveTagCatalog(ctx, admin, records.TagCatalog{Items: []records.TagOption{
		{Key: "legacy_key", Label: "Зелёный", Labels: map[string]string{"en": "Green"}, Active: true},
	}})
	if err != nil {
		t.Fatal(err)
	}
	first := fCreate(t, repo, admin, "Deal", map[string]any{"name": "Green", "tags": []any{"legacy_key"}})
	fCreate(t, repo, admin, "Deal", map[string]any{"name": "Green"})
	const filter = `{"op":"and","args":[{"field":"name","op":"contains","value":"Green"},{"field":"tags","op":"contains","value":"legacy_key"}]}`
	shared, err := repo.CreateView(ctx, admin, "Deal", records.ViewSpec{
		Name: "By tag", Scope: records.SharedView, Filter: json.RawMessage(filter), Display: json.RawMessage(`{"mode":"list"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	handler := v1.NewRecordRouter(accounts, &recordhttp.Handler{Repository: repo.RecordRepository, Snapshot: repo.snapshot})
	call := func(method, path, body string, status int, dest any) {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, method, "/records/Deal/"+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+key.Token)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != status || bytes.Contains(res.Body.Bytes(), []byte("legacy_key")) {
			t.Fatal(path, res.Code, res.Body)
		}
		if dest != nil {
			if err := json.Unmarshal(res.Body.Bytes(), dest); err != nil {
				t.Fatal(err, res.Body)
			}
		}
	}
	var list records.ViewList
	grant("name")
	call("GET", "views", "", 200, &list)
	if len(list.Items) != 0 {
		t.Fatal("filter on an unreadable field", list)
	}
	grant("name", "tags")
	call("GET", "views", "", 200, &list)
	if len(list.Items) != 1 || list.Items[0].ID != shared.ID || len(list.Items[0].Display) != 0 || !bytes.Contains(list.Items[0].Filter, []byte("Зелёный")) {
		t.Fatal(list)
	}
	var page records.QueryPage
	call("POST", "query", `{"filter":`+string(list.Items[0].Filter)+`}`, 200, &page)
	if len(page.Items) != 1 || page.Items[0].ID != first.ID {
		t.Fatal("shared filter must be reusable by an integration", page)
	}

	const personal = `"name":"My view","scope":"personal","filter":{"field":"tags","op":"notContains","value":"GREEN"}`
	var created, replaced records.SavedView
	call("POST", "views", "{"+personal+`,"display":{"mode":"list"}}`, 400, nil)
	call("POST", "views", "{"+personal+`,"builtin":"table"}`, 400, nil)
	call("POST", "views", "{"+personal+"}", 201, &created)
	if !bytes.Contains(created.Filter, []byte("Зелёный")) {
		t.Fatal("expected base label", string(created.Filter))
	}
	path := "views/" + created.ID
	// Simulate a definition with existing browser metadata. An integration
	// can replace only the portion of the document exposed by its contract.
	if _, err := pool.Exec(ctx, "UPDATE "+savedViews+` SET spec=jsonb_set(spec::jsonb,'{display}','{"mode":"list"}') WHERE id=$1`, created.ID); err != nil {
		t.Fatal(err)
	}
	call("PUT", path, `{"version":1,`+strings.Replace(personal, "GREEN", "Missing", 1)+"}", 400, nil)
	call("PUT", path, `{"version":1,`+personal+"}", 200, &replaced)
	if replaced.Version != 2 || len(replaced.Display) != 0 || !bytes.Contains(replaced.Filter, []byte("Зелёный")) {
		t.Fatal("replacement", replaced)
	}
	var mode string
	if err := pool.QueryRow(ctx, "SELECT spec->'display'->>'mode' FROM "+savedViews+" WHERE id=$1", created.ID).Scan(&mode); err != nil || mode != "list" {
		t.Fatal("integration replacement lost the display mode", err, mode)
	}
	// A tag rename changes the rendered predicate in both views. The
	// original catalog version still works because saving a filter is read-only.
	tags.Items[0].Label = "Лайм"
	tags, err = repo.SaveTagCatalog(ctx, admin, tags)
	if err != nil {
		t.Fatal(err)
	}
	call("GET", "views", "", 200, &list)
	if len(list.Items) != 2 {
		t.Fatal(list)
	}
	for _, v := range list.Items {
		if !bytes.Contains(v.Filter, []byte("Лайм")) {
			t.Fatal("saved predicate lost its tag", string(v.Filter))
		}
	}
	tags.Items = []records.TagOption{}
	if _, err := repo.SaveTagCatalog(ctx, admin, tags); err != nil {
		t.Fatal(err)
	}
	call("GET", "views", "", 200, &list)
	if len(list.Items) != 0 {
		t.Fatal("exposed a stale filter", list)
	}
	web, err := repo.Views(ctx, admin, "Deal")
	if err != nil || len(web.Items) != 1 || !bytes.Contains(web.Items[0].Filter, []byte("legacy_key")) {
		t.Fatal("stored browser filter changed", web, err)
	}
}

func TestSavedViewLifecycle(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"}}}`)}})
	list, err := repo.Views(ctx, admin, "Deal")
	if err != nil || !list.CanCreateShared || !list.CanCreatePersonal || list.Items == nil || list.Preferences.Favorites == nil {
		t.Fatal(list, err)
	}
	spec := records.ViewSpec{
		Name: "Ranked", Scope: records.PersonalView,
		Columns: []records.ViewColumn{{Field: "name", Width: 180, Pinned: "left"}, {Field: "rank", Hidden: true}},
		Sort:    []records.QuerySort{{Field: "rank", Desc: true}},
		Filter:  json.RawMessage(`{"expr":"{rank} * 2","op":"gt","value":"5"}`),
	}
	view, err := repo.CreateView(ctx, admin, "Deal", spec)
	if err != nil || !records.ValidID(view.ID) || view.Version != 1 || !view.Editable {
		t.Fatal(view, err)
	}
	// Public configuration is replayable without losing individual choices.
	db := &Service{sessionPool: pool}
	if err := db.PublishCatalog(ctx, repo.snapshot(), false); err != nil {
		t.Fatal(err)
	}
	list, err = repo.Views(ctx, admin, "Deal")
	if err != nil || len(list.Items) != 1 || !slices.Equal(list.Items[0].Columns, spec.Columns) || !slices.Equal(list.Items[0].Sort, spec.Sort) {
		t.Fatal(list, err)
	}
	fCreate(t, repo, admin, "Deal", map[string]any{"name": "low", "rank": 2})
	high := fCreate(t, repo, admin, "Deal", map[string]any{"name": "high", "rank": 4})
	page, err := repo.Query(ctx, admin, "Deal", records.Query{Filter: list.Items[0].Filter, Sort: list.Items[0].Sort})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != high.ID {
		t.Fatal(page, err)
	}
	if _, err := repo.ReplaceView(ctx, admin, "Deal", view.ID, 1, records.ViewSpec{Scope: records.SharedView, Name: "changed", SmartFilter: true, Filter: spec.Filter}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("changed a tab into a smart filter", err)
	}
	spec.Name = "Renamed"
	updated, err := repo.ReplaceView(ctx, admin, "Deal", view.ID, 1, spec)
	if err != nil || updated.Version != 2 || updated.Name != spec.Name {
		t.Fatal(updated, err)
	}
	if _, err := repo.ReplaceView(ctx, admin, "Deal", view.ID, 1, spec); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	if err := repo.DeleteView(ctx, admin, "Deal", view.ID, 1); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	prefs := records.ViewPreferences{Favorites: []string{view.ID}, DefaultID: view.ID}
	first, err := repo.SetViewPreferences(ctx, admin, "Deal", prefs)
	if err != nil || first.Version != 1 {
		t.Fatal(first, err)
	}
	if _, err := repo.SetViewPreferences(ctx, admin, "Deal", prefs); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
	if _, err := repo.SetViewPreferences(ctx, admin, "User", prefs); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("cross-object reference", err)
	}
	if _, err := repo.SetViewPreferences(ctx, admin, "Deal", first); err != nil {
		t.Fatal(err)
	}
	if err := repo.DeleteView(ctx, admin, "Deal", view.ID, 2); err != nil {
		t.Fatal(err)
	}
	list, err = repo.Views(ctx, admin, "Deal")
	if err != nil || len(list.Items) != 0 || list.Preferences.DefaultID != "" || list.Preferences.Version != 3 || len(list.Preferences.Favorites) != 0 || list.Preferences.Favorites == nil {
		t.Fatal(list, err)
	}
	if _, err := pool.Exec(ctx, "ALTER TABLE "+savedViews+" RENAME TO lost_views; CREATE TABLE "+savedViews+"(LIKE mpcrm_records.lost_views INCLUDING ALL)"); err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, repo.snapshot(), false); err == nil {
		t.Fatal("accepted replaced view store")
	}
}

func TestSavedViewBrowserDisplay(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{}`)}})
	filter, err := repo.CreateView(ctx, admin, "Deal", records.ViewSpec{
		Name: "Personal", Scope: records.PersonalView, SmartFilter: true,
		Filter: json.RawMessage(`{"field":"name","op":"eq","value":"open"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	tab, err := repo.CreateView(ctx, admin, "Deal", records.ViewSpec{Name: "Team", Scope: records.PersonalView})
	if err != nil {
		t.Fatal(err)
	}
	h := recordhttp.Handler{Repository: repo.RecordRepository, Snapshot: repo.snapshot}
	path := "/records/Deal/views/" + tab.ID
	route, ok := recordhttp.Match(path)
	if !ok {
		t.Fatal("view route")
	}
	publish := func(display string) error {
		r := httptest.NewRequestWithContext(ctx, "PUT", path, strings.NewReader(
			`{"scope":"shared","version":1,"name":"Team","display":`+display+`}`))
		r.Header.Set("Content-Type", "application/json")
		_, err := h.Execute(httptest.NewRecorder(), r, admin, route)
		return err
	}
	for _, display := range []string{
		`{"filterId":"` + filter.ID + `"}`,
		`{"filterFavorites":["` + filter.ID + `"]}`,
		`{"tableColors":{"mode":"rules","rules":[{"view":"` + filter.ID + `","tone":{"palette":"amber","shade":"400"}}]}}`,
		`{"search":"temporary"}`,
		`{"mode":"board","visibleFields":[]}`,
		`{"mode":"board","boardOrder":"left"}`,
		`{"mode":"board","laneOrder":[3]}`,
		`{"mode":"board","boardTotal":{"field":"amount","op":"invalid"}}`,
		`{"mode":"board","createInOptions":true}`,
		`{"mode":"board","quickEntry":1}`,
		`{"mode":"board","quickEntryHidden":[null]}`,
		`{"mode":"board","extra":["a.b.c"]}`,
		`{"mode":"board","boardColors":{"mode":"field","field":2}}`,
	} {
		if err := publish(display); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("published private input", display, err)
		}
	}
	const display = `{"layout":"twoLines","mode":"list"}`
	if err := publish(display); err != nil {
		t.Fatal(err)
	}
	list, err := repo.Views(ctx, admin, "Deal")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(list.Items)
	if err != nil || len(list.Items) != 2 || !bytes.Contains(raw, []byte(`"display":`+display)) {
		t.Fatal("lost presentation", string(raw), err)
	}
}

func TestTaskBoardViewScope(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	reader := discussionMember(t, repo, admin, "board.reader")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Reader", "key": "reader",
		"users": []any{map[string]any{"id": reader.SubjectID}}})
	for _, object := range []string{"Task", "TaskBoard", "TaskList"} {
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all"},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	fCreate(t, repo, admin, "TaskList", map[string]any{"name": "Private", "private": true})
	boards, err := repo.Query(ctx, admin, "TaskBoard", records.Query{Limit: 10})
	if err != nil || len(boards.Items) != 1 {
		t.Fatal(boards, err)
	}
	id := boards.Items[0].ID
	h := recordhttp.Handler{Repository: repo.RecordRepository, Snapshot: repo.snapshot}
	const path = "/records/Task/views"
	route, _ := recordhttp.Match(path)
	create := func() error {
		r := httptest.NewRequestWithContext(ctx, "POST", path, strings.NewReader(
			`{"scope":"shared","name":"Board","taskBoard":"`+id+`","display":{"mode":"board","extra":["name"],"quickEntry":false,"quickEntryHidden":["open"]}}`))
		r.Header.Set("Content-Type", "application/json")
		_, err := h.Execute(httptest.NewRecorder(), r, admin, route)
		return err
	}
	if err := create(); err != nil {
		t.Fatal(err)
	}
	if err := create(); !errors.Is(err, records.ErrConflict) {
		t.Fatal("duplicate board settings", err)
	}
	mine, err := repo.Views(ctx, admin, "Task")
	if err != nil || len(mine.Items) != 1 {
		t.Fatal(mine, err)
	}
	raw, err := json.Marshal(mine.Items)
	if err != nil || !bytes.Contains(raw, []byte(`"quickEntry":false`)) || !bytes.Contains(raw, []byte(`"quickEntryHidden":["open"]`)) {
		t.Fatal("lost board quick entry settings", string(raw), err)
	}
	theirs, err := repo.Views(ctx, reader, "Task")
	if err != nil || len(theirs.Items) != 0 || len(theirs.Unavailable) != 0 {
		t.Fatal("shared settings revealed a private board", theirs, err)
	}
	after, err := repo.Query(ctx, admin, "TaskBoard", records.Query{Limit: 10})
	if err != nil || len(after.Items) != 1 || after.Items[0].ID != id || after.Items[0].Version != boards.Items[0].Version {
		t.Fatal("sharing edited the source board", after, err)
	}
}

func TestSavedViewScope(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{}`)}})
	reader := discussionMember(t, repo, admin, "view.reader")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Reader", "key": "reader",
		"users": []any{map[string]any{"id": reader.SubjectID}}})
	if err := repo.publishACL(ctx, admin, "Deal", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", Fields: []string{"name"}},
	}}); err != nil {
		t.Fatal(err)
	}
	spec := records.ViewSpec{
		Scope: records.PersonalView, Name: "Open",
		Columns: []records.ViewColumn{{Field: "name", Width: 200}},
		Sort:    []records.QuerySort{{Field: "name"}},
		Filter:  json.RawMessage(`{"field":"name","op":"eq","value":"open"}`),
	}
	first, err := repo.CreateView(ctx, admin, "Deal", spec)
	if err != nil {
		t.Fatal(err)
	}
	check := func(p iam.Principal, version int64) {
		t.Helper()
		list, err := repo.Views(ctx, p, "Deal")
		if err != nil {
			t.Fatal(err)
		}
		if version == 0 && len(list.Items) == 0 && list.Preferences.DefaultID == "" && len(list.Preferences.Favorites) == 0 {
			return
		}
		if len(list.Items) != 1 || list.Items[0].ID != first.ID || list.Items[0].Version != version ||
			list.Items[0].Scope != spec.Scope || !slices.Equal(list.Items[0].Columns, spec.Columns) ||
			!slices.Equal(list.Items[0].Sort, spec.Sort) || !bytes.Equal(list.Items[0].Filter, spec.Filter) {
			t.Fatal("unexpected saved view", list, version)
		}
	}
	check(reader, 0)
	spec.Scope = records.SharedView
	if _, err = repo.ReplaceView(ctx, admin, "Deal", first.ID, 1, spec); err != nil {
		t.Fatal(err)
	}
	check(admin, 2)
	check(reader, 2)
	if _, err = repo.SetViewPreferences(ctx, reader, "Deal", records.ViewPreferences{Favorites: []string{first.ID}, DefaultID: first.ID}); err != nil {
		t.Fatal(err)
	}
	spec.Scope = records.PersonalView
	if _, err = repo.ReplaceView(ctx, admin, "Deal", first.ID, 1, spec); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale scope change", err)
	}
	if _, err = repo.ReplaceView(ctx, admin, "Deal", first.ID, 2, spec); err != nil {
		t.Fatal(err)
	}
	check(admin, 3)
	check(reader, 0)
}

func TestSavedViewAccess(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{
	"fields":{"owner":{"type":"relation"},"peers":{"type":"relation_many"},"secret":{"type":"short_text"}},
	"relations":{"owner":{"targets":["User"]},"peers":{"targets":["Deal"]}}}`)}})
	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "View reader", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Reader", "key": "reader", "users": []any{map[string]any{"id": actor.SubjectID}}})
	policy := records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own", Fields: []string{"name", "peers"}}}}
	if err := repo.publishACL(ctx, admin, "Deal", policy); err != nil {
		t.Fatal(err)
	}
	hidden := fCreate(t, repo, admin, "Deal", map[string]any{"name": "hidden", "ownerId": admin.SubjectID})
	create := func(p iam.Principal, s records.ViewSpec) records.SavedView {
		t.Helper()
		view, err := repo.CreateView(ctx, p, "Deal", s)
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	private := create(admin, records.ViewSpec{Name: "private", Scope: records.PersonalView})
	shared := create(admin, records.ViewSpec{Name: "shared", Scope: records.SharedView, Filter: json.RawMessage(`{"field":"name","op":"eq","value":"ok"}`)})
	for _, s := range []records.ViewSpec{
		{Name: "secret filter", Filter: json.RawMessage(`{"op":"or","args":[{"field":"name","op":"isNull"},{"field":"secret","op":"eq","value":"secret"}]}`)},
		{Name: "secret sort", Sort: []records.QuerySort{{Field: "secret"}}},
		{Name: "secret column", Columns: []records.ViewColumn{{Field: "secret", Hidden: true}}},
		{Name: "secret link", Filter: json.RawMessage(`{"field":"peers","op":"has","value":"` + hidden.ID + `"}`)},
		{Name: "secret link membership", Filter: json.RawMessage(`{"field":"peers","op":"notContains","value":"` + hidden.ID + `"}`)},
	} {
		s.Scope = records.SharedView
		create(admin, s)
		s.Scope = records.PersonalView
		if _, err := repo.CreateView(ctx, actor, "Deal", s); !errors.Is(err, records.ErrInvalid) {
			t.Fatal(s.Name, err)
		}
	}
	list, err := repo.Views(ctx, actor, "Deal")
	if err != nil || len(list.Items) != 1 || list.Items[0].ID != shared.ID || list.Items[0].Editable || !list.CanCreatePersonal || list.CanCreateShared {
		t.Fatal(list, err)
	}
	if _, err := repo.CreateView(ctx, actor, "Deal", shared.ViewSpec); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("published as reader", err)
	}
	if err := repo.DeleteView(ctx, actor, "Deal", shared.ID, 1); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	if err := repo.DeleteView(ctx, actor, "Deal", private.ID, 1); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := repo.SetViewPreferences(ctx, actor, "Deal", records.ViewPreferences{Favorites: []string{private.ID}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	mine := create(actor, private.ViewSpec)
	if err := repo.DeleteView(ctx, admin, "Deal", mine.ID, 1); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("admin deleted someone else's preferences", err)
	}
	if _, err := repo.SetViewPreferences(ctx, actor, "Deal", records.ViewPreferences{Favorites: []string{mine.ID, shared.ID}, DefaultID: shared.ID}); err != nil {
		t.Fatal(err)
	}
	list, err = repo.Views(ctx, admin, "Deal")
	if err != nil || list.Preferences.Version != 0 || len(list.Items) != 7 {
		t.Fatal(list, err)
	}
	// Recheck the whole definition and preferences against the current ACL.
	policy.Grants[0].Fields = []string{"peers"}
	if err := repo.publishACL(ctx, admin, "Deal", policy); err != nil {
		t.Fatal(err)
	}
	actor.KeyScopes = []string{iam.RecordReadScope}
	list, err = repo.Views(ctx, actor, "Deal")
	if err != nil || len(list.Items) != 1 || list.Items[0].ID != mine.ID || list.Items[0].Editable || list.CanCreatePersonal || list.Preferences.DefaultID != "" || !slices.Equal(list.Preferences.Favorites, []string{mine.ID}) {
		t.Fatal(list, err)
	}
	if err := repo.DeleteView(ctx, actor, "Deal", mine.ID, 1); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("read-only key mutated view", err)
	}
	actor.KeyScopes = []string{iam.RecordWriteScope}
	if _, err := repo.CreateView(ctx, actor, "Deal", private.ViewSpec); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("write-only key read view metadata", err)
	}
	actor.KeyScopes = key.Scopes
	if err := accounts.RevokeRecordKey(ctx, admin, key.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Views(ctx, actor, "Deal"); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("revoked key", err)
	}
}

func TestSharedFilterDelegation(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Deal.json":  {Data: []byte(`{"fields":{"secret":{"type":"short_text"}}}`)},
		"definition/objects/Other.json": {Data: []byte(`{}`)},
	})
	editor := discussionMember(t, repo, admin, "filter.editor")
	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Filter reader", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Editor", "key": "editor",
		"users": []any{map[string]any{"id": editor.SubjectID}, map[string]any{"id": api.SubjectID}}})
	policy := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all", Fields: []string{"name"}}}}
	if err := repo.publishACL(ctx, admin, "Deal", policy); err != nil {
		t.Fatal(err)
	}
	filter := records.ViewSpec{Name: "Open", Scope: records.SharedView, Filter: json.RawMessage(`{"field":"name","op":"eq","value":"open"}`)}
	if _, err := repo.CreateView(ctx, editor, "Deal", filter); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("object read alone allowed publication", err)
	}
	repo.publishAdminPolicy(t, "sharedFilters", `{"editor":{"update":{}}}`)
	if _, err := repo.CreateView(ctx, editor, "Other", filter); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("published for an unreadable object", err)
	}
	if _, err := repo.CreateView(ctx, api, "Deal", filter); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("record key used an administrative grant", err)
	}
	create := func(owner iam.Principal, spec records.ViewSpec) records.SavedView {
		t.Helper()
		view, err := repo.CreateView(ctx, owner, "Deal", spec)
		if err != nil || !view.Editable {
			t.Fatal(view, err)
		}
		return view
	}
	saved := create(editor, filter)
	other := create(admin, filter)
	private := filter
	private.Scope = records.PersonalView
	mine := create(editor, private)
	theirs := create(admin, private)
	if _, err := repo.ReplaceView(ctx, editor, "Deal", mine.ID, 1, filter); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("delegated editor published a personal view", err)
	}
	if _, err := repo.ReplaceView(ctx, editor, "Deal", theirs.ID, 1, private); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("updated a private filter of another user", err)
	}
	if err := repo.DeleteView(ctx, editor, "Deal", theirs.ID, 1); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("deleted a private filter of another user", err)
	}
	if _, err := repo.ReplaceView(ctx, editor, "Deal", other.ID, 1, private); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("changed the scope", err)
	}
	secret := filter
	secret.Filter = json.RawMessage(`{"field":"secret","op":"eq","value":"hidden"}`)
	hidden := create(admin, secret)
	if _, err := repo.ReplaceView(ctx, editor, "Deal", saved.ID, 1, secret); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("saved unreadable criteria", err)
	}
	columns, sort := filter, filter
	columns.Columns = []records.ViewColumn{{Field: "name"}}
	sort.Sort = []records.QuerySort{{Field: "name"}}
	protected := []records.SavedView{hidden}
	for _, spec := range []records.ViewSpec{columns, sort, {Name: "Empty", Scope: records.SharedView}} {
		protected = append(protected, create(admin, spec))
		if _, err := repo.CreateView(ctx, editor, "Deal", spec); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("published a full view", spec, err)
		}
		if _, err := repo.ReplaceView(ctx, editor, "Deal", saved.ID, 1, spec); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("converted a filter to a full view", spec, err)
		}
	}
	for _, view := range protected {
		if _, err := repo.ReplaceView(ctx, editor, "Deal", view.ID, 1, filter); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("replaced a protected view with a filter", view, err)
		}
		if err := repo.DeleteView(ctx, editor, "Deal", view.ID, 1); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("deleted a protected view", view, err)
		}
	}
	list, err := repo.Views(ctx, editor, "Deal")
	if err != nil || !list.CanCreatePersonal || list.CanCreateShared || len(list.Items) != 6 {
		t.Fatal(list, err)
	}
	for _, view := range list.Items {
		if view.ID == hidden.ID || view.ID == theirs.ID || view.Editable != (view.ID == saved.ID || view.ID == other.ID || view.ID == mine.ID) {
			t.Fatal("unexpected visibility or editability", view)
		}
	}
	filter.Name = "Pending"
	if updated, err := repo.ReplaceView(ctx, editor, "Deal", other.ID, 1, filter); err != nil || updated.Version != 2 || !updated.Editable {
		t.Fatal(updated, err)
	}
	if err := repo.DeleteView(ctx, editor, "Deal", other.ID, 1); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("deleted a stale version", err)
	}
	if err := repo.DeleteView(ctx, editor, "Deal", other.ID, 2); err != nil {
		t.Fatal(err)
	}
	repo.publishAdminPolicy(t, "sharedFilters", `{"editor":{}}`)
	if err := repo.DeleteView(ctx, editor, "Deal", saved.ID, 1); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("retained delegated rights after revocation", err)
	}
}

func TestSavedViewConcurrentReplacement(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{}`)}})
	view, err := repo.CreateView(ctx, admin, "Deal", records.ViewSpec{Name: "original", Scope: records.SharedView})
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	done := make(chan error, 2)
	for _, title := range []string{"first tab", "second tab"} {
		go func() {
			<-start
			_, err := repo.ReplaceView(ctx, admin, "Deal", view.ID, view.Version, records.ViewSpec{Name: title, Scope: records.SharedView})
			done <- err
		}()
	}
	close(start)
	a, b := <-done, <-done
	if a != nil {
		a, b = b, a
	}
	if a != nil || !errors.Is(b, records.ErrVersionConflict) {
		t.Fatalf("expected one replacement and one stale request, got %v, %v", a, b)
	}
	list, err := repo.Views(ctx, admin, "Deal")
	if err != nil || len(list.Items) != 1 || list.Items[0].Version != 2 || list.Items[0].Name == "original" {
		t.Fatal(list, err)
	}
}

func TestShareSavedView(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{
		"fields":{"secret":{"type":"short_text"},"peers":{"type":"relation_many"}},
		"relations":{"peers":{"targets":["Deal"]}}}`)}})
	sender := discussionMember(t, repo, admin, "view_sender")
	recipient := discussionMember(t, repo, admin, "recipient")
	unassigned := discussionMember(t, repo, admin, "unassigned")
	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "View integration", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	integration, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Readers", "key": "view_readers",
		"users": []any{map[string]any{"id": sender.SubjectID}, map[string]any{"id": recipient.SubjectID}, map[string]any{"id": integration.SubjectID}},
	})
	policy := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own", Fields: []string{"name", "peers"}}}}
	publish := func() {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Deal", policy); err != nil {
			t.Fatal(err)
		}
	}
	publish()
	create := func(owner iam.Principal, spec records.ViewSpec) records.SavedView {
		t.Helper()
		v, err := repo.CreateView(ctx, owner, "Deal", spec)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	source := create(sender, records.ViewSpec{
		Name: "Mine", Scope: records.PersonalView, SmartFilter: true, ReplaceFilter: true,
		Filter: json.RawMessage(`{"field":"name","op":"eq","value":"ok"}`),
	})
	source.Name = "Edited"
	source, err = repo.ReplaceView(ctx, sender, "Deal", source.ID, 1, source.ViewSpec)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.SetViewPreferences(ctx, sender, "Deal", records.ViewPreferences{DefaultID: source.ID}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("smart filter accepted as default tab", err)
	}
	tab := create(sender, records.ViewSpec{Name: "Tab", Scope: records.PersonalView})
	if _, err := repo.ReplaceView(ctx, sender, "Deal", tab.ID, tab.Version, source.ViewSpec); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("changed the kind of a saved definition", err)
	}
	if _, err := repo.SetViewPreferences(ctx, sender, "Deal", records.ViewPreferences{Favorites: []string{source.ID}, DefaultID: tab.ID}); err != nil {
		t.Fatal(err)
	}
	share := func(p iam.Principal, v records.SavedView, to string, want error) {
		t.Helper()
		if err := repo.ShareView(ctx, p, "Deal", v.ID, v.Version, to); !errors.Is(err, want) {
			t.Fatalf("share %q: got %v, want %v", v.Name, err, want)
		}
	}
	colored := create(sender, records.ViewSpec{Name: "Colored", Scope: records.PersonalView,
		Display: json.RawMessage(`{"mode":"table","tableColors":{"mode":"rules","rules":[{"view":"` + source.ID + `","tone":{"palette":"amber","shade":"400"}}]}}`)})
	share(sender, colored, recipient.SubjectID, records.ErrNotFound)
	if err := repo.DeleteView(ctx, sender, "Deal", colored.ID, colored.Version); err != nil {
		t.Fatal(err)
	}
	stale := source
	stale.Version--
	share(sender, stale, recipient.SubjectID, records.ErrVersionConflict)
	share(admin, source, recipient.SubjectID, records.ErrNotFound)
	share(sender, source, sender.SubjectID, records.ErrInvalid)
	share(sender, source, records.NewID(), records.ErrNotFound)
	share(sender, source, iam.SystemUserID, records.ErrNotFound)
	share(sender, source, unassigned.SubjectID, records.ErrNotFound)
	share(sender, source, integration.SubjectID, records.ErrNotFound)
	share(integration, create(integration, source.ViewSpec), recipient.SubjectID, records.ErrForbidden)
	private := create(admin, records.ViewSpec{Name: "Private", Scope: records.PersonalView, Columns: []records.ViewColumn{{Field: "secret", Hidden: true}}})
	share(admin, private, recipient.SubjectID, records.ErrNotFound)
	row := fCreate(t, repo, admin, "Deal", map[string]any{"name": "unreadable"})
	reference := create(admin, records.ViewSpec{Name: "Reference", Scope: records.PersonalView, Filter: json.RawMessage(`{"field":"peers","op":"has","value":"` + row.ID + `"}`)})
	share(admin, reference, recipient.SubjectID, records.ErrNotFound)
	global := create(admin, records.ViewSpec{Name: "Global", Scope: records.SharedView})
	share(admin, global, recipient.SubjectID, records.ErrForbidden)
	if err := repo.DeleteView(ctx, admin, "Deal", global.ID, global.Version); err != nil {
		t.Fatal(err)
	}
	if err := repo.service.SessionRepository().Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err := accounts.SetAccountBlocked(ctx, admin, recipient.SubjectID, true); err != nil {
		t.Fatal(err)
	}
	share(sender, source, recipient.SubjectID, records.ErrNotFound)
	if err := accounts.SetAccountBlocked(ctx, admin, recipient.SubjectID, false); err != nil {
		t.Fatal(err)
	}
	// Refused deliveries must never create a hidden view that can reappear.
	var count int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM "+savedViews+" WHERE owner_id=$1", recipient.SubjectID).Scan(&count); err != nil || count != 0 {
		t.Fatal("rejected copy was persisted", count, err)
	}
	share(sender, source, recipient.SubjectID, nil)
	list, err := repo.Views(ctx, recipient, "Deal")
	if err != nil || len(list.Items) != 1 || list.Preferences.DefaultID != "" || len(list.Preferences.Favorites) != 0 || list.Preferences.Version != 0 {
		t.Fatal("unexpected recipient settings", list, err)
	}
	received := list.Items[0]
	if received.ID == source.ID || received.Scope != records.PersonalView || !received.Editable || received.Version != 1 ||
		!received.SmartFilter || !received.ReplaceFilter || received.Name != source.Name || string(received.Filter) != string(source.Filter) {
		t.Fatal("wrong personal copy", received)
	}
	if err := repo.DeleteView(ctx, sender, "Deal", received.ID, received.Version); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("sender could delete recipient's copy", err)
	}
	received.Name = "Independent"
	if _, err := repo.ReplaceView(ctx, recipient, "Deal", received.ID, received.Version, received.ViewSpec); err != nil {
		t.Fatal(err)
	}
	original, err := repo.Views(ctx, sender, "Deal")
	if err != nil || len(original.Items) != 2 || original.Preferences.DefaultID != tab.ID ||
		!slices.Equal(original.Preferences.Favorites, []string{source.ID}) ||
		!slices.ContainsFunc(original.Items, func(item records.SavedView) bool {
			return item.ID == source.ID && item.Name == source.Name && item.Version == source.Version && item.SmartFilter
		}) {
		t.Fatal("original changed", original, err)
	}
	// A reader who lost access to a filter cannot relay it to an administrator.
	policy.Grants[0].Fields = []string{"peers"}
	publish()
	share(sender, source, admin.SubjectID, records.ErrNotFound)
	if hidden, err := repo.Views(ctx, recipient, "Deal"); err != nil || len(hidden.Items) != 0 {
		t.Fatal("copy remained visible", hidden, err)
	}
	policy.Grants[0].Fields = []string{"name", "peers"}
	publish()
	if _, err := pool.Exec(ctx, "INSERT INTO "+savedViews+"(object_key,owner_id,version,spec) SELECT object_key,owner_id,1,spec FROM "+savedViews+" CROSS JOIN generate_series(1,$2::integer) WHERE id=$1", received.ID, records.MaxViewsPerScope-1); err != nil {
		t.Fatal(err)
	}
	share(sender, source, recipient.SubjectID, records.ErrConflict)
}

func TestSavedViewInvalidCriteria(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{}`)}})
	for _, spec := range []records.ViewSpec{
		{Filter: json.RawMessage(`{"field":"name","op":"eq","value":{"source":"name"}}`)},
		{Filter: json.RawMessage(`{"expr":"{$source.name}","op":"isNull"}`)},
		{Filter: json.RawMessage(`{"op":"not","args":[{"field":"lost","op":"isNull"}]}`)},
		{Sort: []records.QuerySort{{Field: "name"}, {Field: "name"}}},
		{Columns: []records.ViewColumn{{Field: "lost", Hidden: true}}},
	} {
		spec.Scope, spec.Name = records.PersonalView, "invalid"
		if _, err := repo.CreateView(ctx, admin, "Deal", spec); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %+v, %v", spec, err)
		}
	}
	list, err := repo.Views(ctx, admin, "Deal")
	if err != nil || len(list.Items) != 0 {
		t.Fatal(list, err)
	}
}

func TestBuiltinViewFilter(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{"fields":{"secret":{"type":"short_text"}}}`)}})
	reader := discussionMember(t, repo, admin, "criteria.reader")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Reader", "key": "reader",
		"users": []any{map[string]any{"id": reader.SubjectID}}})
	grant := func(fields ...string) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Deal", records.ObjectACL{Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all", Fields: fields},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	grant("name", "secret")
	h := recordhttp.Handler{Repository: repo.RecordRepository, Snapshot: repo.snapshot}
	const path = "/records/Deal/views"
	send := func(p iam.Principal, method, suffix, body string) (recordhttp.Result, error) {
		t.Helper()
		route, _ := recordhttp.Match(path + suffix)
		r := httptest.NewRequestWithContext(ctx, method, path+suffix, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		return h.Execute(httptest.NewRecorder(), r, p, route)
	}
	const spec = `"name":"Table","scope":"personal","builtin":"table"`
	const input = `{` + spec + `,"filter":{"field":"secret","op":"eq","value":"hidden"}}`
	result, err := send(reader, "POST", "", input)
	if err != nil {
		t.Fatal(err)
	}
	tab := result.Body.(records.SavedView)
	if _, err := send(reader, "POST", "", input); !errors.Is(err, records.ErrConflict) {
		t.Fatal("duplicated a built-in tab", err)
	}
	if _, err := send(reader, "PUT", "/"+tab.ID, strings.Replace(input, `"table"`, `"calendar","version":1`, 1)); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("reassigned a filter to another tab", err)
	}
	if _, err := send(reader, "PUT", "/"+tab.ID, `{"version":1,`+spec+`}`); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ReplaceView(ctx, reader, "Deal", tab.ID, tab.Version, tab.ViewSpec); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale filter write", err)
	}
	if _, err := repo.ReplaceView(ctx, reader, "Deal", tab.ID, 2, tab.ViewSpec); err != nil {
		t.Fatal(err)
	}
	grant("name")
	result, err = send(reader, "GET", "", "")
	raw, _ := json.Marshal(result.Body)
	if err != nil || !bytes.Contains(raw, []byte(`"unavailable":["table"]`)) || bytes.Contains(raw, []byte("secret")) || bytes.Contains(raw, []byte(tab.ID)) {
		t.Fatal("expected only the inaccessible tab key", string(raw), err)
	}
	grant("name", "secret")
	restored, err := repo.Views(ctx, reader, "Deal")
	if err != nil || len(restored.Items) != 1 || restored.Items[0].Version != 3 || !bytes.Equal(restored.Items[0].Filter, tab.Filter) {
		t.Fatal("did not recover the original filter", restored, err)
	}
}

func TestBoundViewFilters(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, pipelineFiles(pipelineDeal))
	reader := discussionMember(t, repo, admin, "task.criteria")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Reader", "key": "reader",
		"users": []any{map[string]any{"id": reader.SubjectID}}})
	if err := repo.publishACL(ctx, admin, "Task", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", Fields: []string{"name"}},
	}}); err != nil {
		t.Fatal(err)
	}
	const filter = `{"field":"name","op":"eq","value":"nested"}`
	for _, tab := range []struct{ object, key string }{
		{"Deal", "pipeline:main"}, {"Task", "task:assignee:mine"}, {"Task", "task:week:today"}, {"Task", "task:calendar:all"}, {"Task", "task:list:mine"},
	} {
		saved, err := repo.CreateView(ctx, admin, tab.object, records.ViewSpec{
			Name: "Automatic", Scope: records.PersonalView, Builtin: tab.key, Filter: json.RawMessage(filter),
		})
		if err != nil || saved.Builtin != tab.key {
			t.Fatalf("automatic tab %q: %v", tab.key, err)
		}
	}
	const board = "task:boards:mine"
	tab, err := repo.CreateView(ctx, admin, "Task", records.ViewSpec{
		Name: "Private title", Scope: records.SharedView, TaskBoard: board, Display: json.RawMessage(`{"mode":"board"}`),
		Filter: json.RawMessage(`{"field":"status","op":"eq","value":"completed"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := repo.Views(ctx, reader, "Task")
	if err != nil || len(theirs.Items) != 0 || !slices.Equal(theirs.Unavailable, []string{board}) {
		t.Fatal("an inaccessible filter must block its board without exposing the definition", theirs, err)
	}
	tab.Filter = json.RawMessage(filter)
	if _, err := repo.ReplaceView(ctx, admin, "Task", tab.ID, tab.Version, tab.ViewSpec); err != nil {
		t.Fatal(err)
	}
	theirs, err = repo.Views(ctx, reader, "Task")
	if err != nil || len(theirs.Items) != 1 || len(theirs.Unavailable) != 0 || string(theirs.Items[0].Filter) != filter {
		t.Fatal("updated shared predicate", theirs, err)
	}
}

func TestTaskBoardPersonalBindingPrecedence(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	reader := discussionMember(t, repo, admin, "board.reader")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Reader", "key": "reader",
		"users": []any{map[string]any{"id": reader.SubjectID}}})
	grant := func(fields []string) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Task", records.ObjectACL{Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all", Fields: fields},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	grant(nil)
	spec := records.ViewSpec{Name: "Mine", Scope: records.PersonalView, TaskBoard: "task:boards:all",
		Display: json.RawMessage(`{"mode":"board"}`), Filter: json.RawMessage(`{"field":"priority","op":"eq","value":"high"}`)}
	mine, err := repo.CreateView(ctx, reader, "Task", spec)
	if err != nil {
		t.Fatal(err)
	}
	predicate, err := repo.CreateView(ctx, reader, "Task", records.ViewSpec{Name: "My filter", Scope: records.PersonalView, SmartFilter: true, Filter: spec.Filter})
	if err != nil {
		t.Fatal(err)
	}
	spec.Display = json.RawMessage(`{"mode":"board","boardColors":{"mode":"rules","rules":[{"view":"` + predicate.ID + `","tone":{"palette":"amber","shade":"400"}}]}}`)
	mine, err = repo.ReplaceView(ctx, reader, "Task", mine.ID, mine.Version, spec)
	if err != nil {
		t.Fatal("personal task board must keep private coloring", err)
	}
	spec.Name, spec.Scope, spec.Filter = "Public", records.SharedView, nil
	if _, err := repo.CreateView(ctx, admin, "Task", spec); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("published a personal color rule", err)
	}
	spec.Display = json.RawMessage(`{"mode":"board"}`)
	shared, err := repo.CreateView(ctx, admin, "Task", spec)
	if err != nil {
		t.Fatal("other users' private settings must not be detectable", err)
	}
	for actor, expected := range map[*iam.Principal]string{&admin: shared.ID, &reader: mine.ID} {
		got, err := repo.Views(ctx, *actor, "Task")
		got.Items = slices.DeleteFunc(got.Items, func(v records.SavedView) bool { return v.SmartFilter })
		if err != nil || len(got.Items) != 1 || got.Items[0].ID != expected {
			t.Fatal("wrong binding", got, err)
		}
	}
	if _, err := repo.SetViewPreferences(ctx, reader, "Task", records.ViewPreferences{Favorites: []string{shared.ID}, DefaultID: shared.ID}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted a shadowed shared preference", err)
	}
	grant([]string{"name"})
	got, err := repo.Views(ctx, reader, "Task")
	if err != nil || len(got.Items) != 0 || !slices.Equal(got.Unavailable, []string{spec.TaskBoard}) {
		t.Fatal("unreadable personal filter must block shared fallback", got, err)
	}
}
