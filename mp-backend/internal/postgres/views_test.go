package postgres

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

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
	if _, err := repo.ReplaceView(ctx, admin, "Deal", view.ID, 1, records.ViewSpec{Scope: records.SharedView, Name: "changed"}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("scope changed", err)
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
