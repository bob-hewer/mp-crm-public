package postgres

import (
	"errors"
	"reflect"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestRecordValuesCanNarrowObjectWideGrants(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/field-types/custom_formula.json": {Data: []byte(`{"component":"expression","attributes":[{"role":"value","kind":"result","storage":"derived","suffix":""}],"settings":{"expressionTemplate":{"kind":"expressionTemplate"},"materialized":{"kind":"boolean"}}}`)},
		"definition/objects/Deal.json":               {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"secret","dedup":true},{"field":"name","dedup":true},{"field":"serial","unique":true,"dedup":true},{"field":"quote","unique":true}],"groups":[{"id":35,"fields":["secret","extra"],"unique":true},{"id":37,"fields":["name","extra"],"unique":true}]}},"fields":{"extra":{"type":"integer"},"serial":{"type":"short_text","settings":{"query":{"filter":false}}},"quote":{"type":"currency"},"owner":{"type":"relation"},"team":{"type":"relation_many"},"peers":{"type":"relation_many"},"amount":{"type":"currency"},"secret":{"type":"short_text"},"copyTitle":{"type":"expression","settings":{"expressionTemplate":{"source":"{name}"}}},"privateResult":{"type":"expression","settings":{"expressionTemplate":{"source":"{name}"}}},"copySecret":{"type":"custom_formula","settings":{"materialized":true,"expressionTemplate":{"source":"{secret}"}}},"viaCopy":{"type":"expression","settings":{"expressionTemplate":{"source":"{copySecret}"}}}},"relations":{"owner":{"targets":["User"]},"team":{"targets":["Group"]},"peers":{"targets":["Deal"]}}}`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	makeRow := func(obj string, values map[string]any) records.Row {
		t.Helper()
		row, e := repo.Create(ctx, admin, obj, records.Change{Values: values})
		if e != nil {
			t.Fatal(e)
		}
		return row
	}
	refs := func(ids ...string) []any {
		out := []any{}
		for _, id := range ids {
			out = append(out, map[string]any{"id": id})
		}
		return out
	}
	role := makeRow("Role", map[string]any{"key": "seller", "name": "Seller", "users": refs(actor.SubjectID)})
	outside := makeRow("Group", map[string]any{"name": "Other"})
	team := makeRow("Group", map[string]any{"name": "Sales", "users": refs(actor.SubjectID)})
	put := func(obj string, p records.ObjectACL) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, obj, p); err != nil {
			t.Fatal(err)
		}
	}
	grant := func(action string) records.RoleGrant {
		return records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"}
	}
	put("User", records.ObjectACL{Grants: []records.RoleGrant{grant("read")}})
	put("Group", records.ObjectACL{Grants: []records.RoleGrant{grant("read")}})
	access := func(action string) records.RoleGrant {
		g := grant(action)
		g.FieldAccess = map[string]metadata.AccessLevel{"name": metadata.AccessOwn, "secret": metadata.AccessNone, "privateResult": metadata.AccessNone}
		g.AttributeAccess = map[string]metadata.AccessLevel{"amountCurrency": metadata.AccessGroup, "quoteCurrency": metadata.AccessNone}
		return g
	}
	policy := records.ObjectACL{OwnerField: "owner", GroupField: "team", Grants: []records.RoleGrant{access("read"), access("create"), access("update"), grant("assign"), grant("relate")}}
	put("Deal", policy)
	schema, err := repo.RecordSchema(ctx, actor, "Deal")
	if err != nil {
		t.Fatal(err)
	}
	wantIndexes := &metadata.ObjectIndexes{
		Fields: []metadata.FieldIndex{{Field: "name", Dedup: true}, {Field: "serial", Unique: true}},
		Groups: []metadata.IndexGroup{{ID: 37, Fields: []string{"name", "extra"}, Unique: true}},
	}
	if !reflect.DeepEqual(schema.Indexes, wantIndexes) {
		t.Fatalf("restricted indexes %v", schema.Indexes)
	}
	if len(schema.Fields["quote"].Attributes) != 1 {
		t.Fatal("expected a partially visible currency", schema.Fields["quote"])
	}
	full, err := repo.RecordSchema(ctx, admin, "Deal")
	if err != nil || full.Indexes == nil || len(full.Indexes.Fields) != 4 || len(full.Indexes.Groups) != 2 ||
		full.Indexes.Fields[0].Field != "secret" || full.Indexes.Fields[3].Field != "quote" || full.Indexes.Groups[0].ID != 35 {
		t.Fatal(full.Indexes, err)
	}
	if _, ok := schema.Fields["privateResult"]; ok {
		t.Fatal("hidden calculation in schema")
	}
	if _, ok := schema.Fields["secret"]; ok {
		t.Fatal("private input in schema")
	}
	for _, key := range []string{"copySecret", "viaCopy"} {
		if result, ok := schema.Fields[key]; !ok || result.Program != nil {
			t.Fatalf("want independent result without private program: %s %+v", key, result)
		}
	}
	if title, ok := schema.Fields["copyTitle"]; !ok || title.Program != nil {
		t.Fatalf("scoped title: %+v", title)
	}
	makeDeal := func(owner string, group bool, peers ...string) records.Row {
		values := map[string]any{"name": "Title", "secret": "private", "ownerId": owner, "amountValue": "100.01", "amountCurrency": "RUB", "peers": refs(peers...)}
		if group {
			values["team"] = refs(outside.ID, team.ID)
		}
		return makeRow("Deal", values)
	}
	foreign := makeDeal(admin.SubjectID, false)
	shared := makeDeal(admin.SubjectID, true)
	owned := makeDeal(actor.SubjectID, false, foreign.ID, shared.ID)
	for _, sample := range []struct {
		owner string
		want  int
	}{{admin.SubjectID, 0}, {actor.SubjectID, 2}} {
		vals := map[string]any{"name": sample.owner, "secret": sample.owner, "ownerId": sample.owner, "extra": 42}
		sampleRow := makeRow("Deal", vals)
		hits, err := repo.Duplicates(ctx, actor, "Deal", map[string]any{"name": sample.owner, "secret": sample.owner, "extra": 42}, "")
		if err != nil || len(hits) != sample.want || len(hits) > 0 && (hits[0].GroupID != 37 || hits[1].GroupID != 0 ||
			!slices.Equal(hits[0].Fields, []string{"name", "extra"}) || !slices.Equal(hits[1].Fields, []string{"name"})) {
			t.Fatal(hits, err)
		}
		if err := repo.Delete(ctx, admin, "Deal", sampleRow.ID, sampleRow.Version); err != nil {
			t.Fatal(err)
		}
	}
	readOnly := actor
	readOnly.KeyScopes = []string{iam.RecordReadScope}
	view, err := repo.RecordSchema(ctx, readOnly, "Deal")
	if err != nil || len(view.Fields) == 0 {
		t.Fatal(view, err)
	}
	for _, f := range view.Fields {
		if f.Create || f.Update {
			t.Fatalf("read-only credential offered a write: %+v", f)
		}
	}
	pick := records.Query{CandidateField: "peers", Source: &records.QuerySource{Object: "Deal", ID: owned.ID}}
	if _, err := repo.Query(ctx, readOnly, "Deal", pick); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("read-only candidate", err)
	}
	pick.FilterText = "name = $source.secret"
	if _, err := repo.Query(ctx, actor, "Deal", pick); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("hidden source", err)
	}
	for _, row := range []records.Row{owned, shared, foreign} {
		got, err := repo.Get(ctx, actor, "Deal", row.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := got.Values["privateResult"]; ok {
			t.Fatal("hidden calculation in projection")
		}
		_, title := got.Values["name"]
		_, currency := got.Values["amountCurrency"]
		_, secret := got.Values["secret"]
		_, stored := got.Values["copySecret"]
		_, indirect := got.Values["viaCopy"]
		_, copied := got.Values["copyTitle"]
		if !stored || !indirect || !copied || got.Values["copySecret"] != "private" || got.Values["viaCopy"] != "private" || got.Values["copyTitle"] != "Title" {
			t.Fatalf("independently readable results missing: %v", got.Values)
		}
		if title != (row.ID == owned.ID) || currency != (row.ID == shared.ID || row.ID == owned.ID) || secret || got.Values["amountValue"] != "100.01" {
			t.Fatalf("values for %s: %#v", row.ID, got.Values)
		}
	}
	query := records.Query{Limit: 2, Fields: []string{"copySecret"}, FilterText: `copySecret = "private"`, IncludeTotal: true, Sort: []records.QuerySort{{Field: "copySecret"}}}
	page, err := repo.Query(ctx, actor, "Deal", query)
	if err != nil || len(page.Items) != 2 || page.Total == nil || *page.Total != 3 || page.Items[0].Values["copySecret"] != "private" {
		t.Fatalf("custom result selection: %+v %v", page, err)
	}
	query.CountOnly = true
	page, err = repo.Query(ctx, actor, "Deal", query)
	if err != nil || page.Total == nil || *page.Total != 3 || len(page.Items) != 0 {
		t.Fatalf("custom result count: %+v %v", page, err)
	}
	for _, hidden := range []records.Query{{FilterText: "privateResult isNull", CountOnly: true}, {Sort: []records.QuerySort{{Field: "privateResult"}}}} {
		if _, err := repo.Query(ctx, actor, "Deal", hidden); !errors.Is(err, records.ErrInvalid) {
			t.Fatalf("hidden result %+v: %v", hidden, err)
		}
	}
	rows, err := repo.List(ctx, actor, "Deal", records.ListOptions{Limit: 10})
	if err != nil || len(rows) != 3 {
		t.Fatalf("field scope narrowed all-row listing: %v %v", rows, err)
	}
	for _, row := range rows {
		if row.ID != owned.ID {
			continue
		}
		links := row.Values["peers"].([]any)
		if len(links) != 2 {
			t.Fatalf("unexpected peers: %v", links)
		}
		for _, link := range links {
			if item := link.(map[string]any); item["name"] != "Title" || item["canOpen"] != true {
				t.Fatalf("missing independently readable relation label: %v", item)
			}
		}
	}
	update := func(row records.Row, values map[string]any) error {
		_, err := repo.Update(ctx, actor, "Deal", row.ID, records.Change{Version: row.Version, Values: values})
		return err
	}
	for _, tc := range []struct {
		row    records.Row
		values map[string]any
	}{
		{foreign, map[string]any{"name": "denied"}}, {owned, map[string]any{"secret": "denied"}},
		{foreign, map[string]any{"amountCurrency": "USD", "amountValue": "1"}},
		{shared, map[string]any{"name": "denied", "ownerId": actor.SubjectID}},
		{owned, map[string]any{"name": "denied", "ownerId": admin.SubjectID}},
	} {
		if err := update(tc.row, tc.values); !errors.Is(err, records.ErrForbidden) {
			t.Fatalf("expected denied %v on %s, got %v", tc.values, tc.row.ID, err)
		}
		got, err := repo.Get(ctx, admin, "Deal", tc.row.ID)
		if err != nil || got.Version != tc.row.Version || got.Values["ownerId"] != tc.row.Values["ownerId"] {
			t.Fatalf("denied change not atomic: %#v %v", got, err)
		}
	}
	if err := update(owned, map[string]any{"name": "new title"}); err != nil {
		t.Fatal(err)
	}
	if err := update(shared, map[string]any{"amountValue": "99", "amountCurrency": "USD"}); err != nil {
		t.Fatal(err)
	}
	preview := func(id string, version int64, values map[string]any) error {
		ref := records.Ref{Object: "Deal", ID: id}
		issues, err := repo.PreviewDraft(ctx, actor, records.Node{Object: "Deal", ID: id, Version: version, Values: values}, nil, map[records.Ref]map[string]any{ref: values})
		if len(issues) != 0 {
			t.Fatalf("unexpected diagnostics: %v", issues)
		}
		return err
	}
	if err := preview(records.NewID(), 0, map[string]any{"name": "created by me", "ownerId": admin.SubjectID}); err != nil {
		t.Fatalf("preview rejected the creator after assigning a different owner: %v", err)
	}
	if err := preview(records.NewID(), 0, map[string]any{"name": "mine", "ownerId": actor.SubjectID}); err != nil {
		t.Fatalf("owned draft preview: %v", err)
	}
	if err := preview(owned.ID, owned.Version+1, map[string]any{"ownerId": admin.SubjectID, "name": "after transfer"}); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("preview ignored changed owner: %v", err)
	}
	// The factory Group.roles edge stores groups on the other side. One
	// matching group among several must suffice in either storage orientation.
	sharedRole := makeRow("Role", map[string]any{"name": "Shared role", "key": "sharedRole", "groups": refs(outside.ID, team.ID)})
	externalRole := makeRow("Role", map[string]any{"name": "External role", "key": "externalRole", "groups": refs(outside.ID)})
	reverse := grant("read")
	reverse.FieldAccess = map[string]metadata.AccessLevel{"name": metadata.AccessGroup}
	put("Role", records.ObjectACL{GroupField: "groups", Grants: []records.RoleGrant{reverse}})
	for _, roleRecord := range []records.Row{sharedRole, externalRole} {
		projected, err := repo.Get(ctx, actor, "Role", roleRecord.ID)
		if err != nil {
			t.Fatal(err)
		}
		_, hasName := projected.Values["name"]
		if hasName != (roleRecord.ID == sharedRole.ID) {
			t.Fatalf("incorrect reverse M:M visibility: %#v", projected)
		}
	}
	// Editing a shared record did not make its editor the assignee or creator.
	check, err := repo.Get(ctx, admin, "Deal", shared.ID)
	if err != nil || check.Values["updatedById"] != actor.SubjectID || check.Values["createdById"] != admin.SubjectID || check.Values["ownerId"] != admin.SubjectID {
		t.Fatalf("unexpected ownership/audit fields on shared record: %v, %v", check.Values, err)
	}
	// Broader value access never makes an inaccessible row readable.
	policy.Grants[0] = records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "own", FieldAccess: map[string]metadata.AccessLevel{"name": metadata.AccessAll}}
	put("Deal", policy)
	for _, ref := range []string{foreign.ID, shared.ID} {
		if _, err := repo.Get(ctx, actor, "Deal", ref); !errors.Is(err, records.ErrNotFound) {
			t.Fatalf("own-only grant exposed a foreign record (id=%s): %v", ref, err)
		}
	}
	// A reader with no complete visible keys cannot distinguish hidden
	// indexes from an object with no configured indexes.
	restricted := access("read")
	restricted.FieldAccess["name"] = metadata.AccessNone
	restricted.FieldAccess["serial"] = metadata.AccessNone
	policy.Grants[0] = restricted
	put("Deal", policy)
	limited, err := repo.RecordSchema(ctx, actor, "Deal")
	if err != nil || limited.Indexes != nil {
		t.Fatal(limited.Indexes, err)
	}
}
