package postgres

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestRecordScopesPairFieldsWithTheirRows(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"},"teams":{"type":"relation_many"},"peers":{"type":"relation_many"},"amount":{"type":"currency"},"memo":{"type":"short_text"}},"relations":{"owner":{"targets":["User"]},"teams":{"targets":["Group"]},"peers":{"targets":["Deal"]}}}`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	invite, err := accounts.IssueInvitation(ctx, admin, "sarah@example.com", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err = iam.NewRegistration(accounts).Register(ctx, "sarah@example.com", "an ordinary test password", &invite); err != nil {
		t.Fatal(err)
	}
	id, _, err := accounts.Credential(ctx, "sarah@example.com")
	if err != nil {
		t.Fatal(err)
	}
	actor := iam.Principal{SubjectID: id}
	refs := func(ids ...string) []any {
		out := []any{}
		for _, id := range ids {
			out = append(out, map[string]any{"id": id})
		}
		return out
	}
	create := func(obj, id string, values map[string]any) records.Row {
		t.Helper()
		r, err := repo.Create(ctx, admin, obj, records.Change{ID: id, Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	own := create("Role", "", map[string]any{"name": "Seller", "key": "seller", "users": refs(id)})
	groupRole := create("Role", "", map[string]any{"name": "Group reader", "key": "group_reader"})
	group := create("Group", "", map[string]any{"name": "Sales", "users": refs(id), "roles": refs(groupRole.ID)})
	put := func(obj string, acl records.ObjectACL) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, obj, acl); err != nil {
			t.Fatal(err)
		}
	}
	policy := records.ObjectACL{OwnerField: "owner", GroupField: "teams", Grants: []records.RoleGrant{
		{RoleID: own.ID, Action: "read", Scope: "own", AttributeAccess: map[string]metadata.AccessLevel{"amountCurrency": metadata.AccessNone, "peersIds": metadata.AccessNone}},
		{RoleID: own.ID, Action: "update", Scope: "own", AttributeAccess: map[string]metadata.AccessLevel{"amountCurrency": metadata.AccessNone}},
		{RoleID: groupRole.ID, Action: "read", Scope: "group", Fields: []string{"peers", "amount", "memo"}, AttributeAccess: map[string]metadata.AccessLevel{"amountValue": metadata.AccessNone, "peersIds": metadata.AccessNone}},
		{RoleID: groupRole.ID, Action: "update", Scope: "group", Fields: []string{"name", "memo"}},
	}}
	put("Deal", policy)
	// Fixed IDs put the denied row before the first accessible row.
	ids := []string{"00000000-0000-4000-8000-000000000010", "00000000-0000-4000-8000-000000000011", "00000000-0000-4000-8000-000000000012"}
	values := func(name, owner string, teams []any) map[string]any {
		return map[string]any{"name": name, "ownerId": owner, "teams": teams, "amountCurrency": "RUB", "amountValue": "100.01"}
	}
	hidden := create("Deal", ids[0], values("Hidden", admin.SubjectID, refs()))
	shared := create("Deal", ids[1], values("Shared", admin.SubjectID, refs(group.ID)))
	mine := values("Mine", id, refs())
	mine["peers"] = refs(shared.ID, hidden.ID)
	private := create("Deal", ids[2], mine)
	// Only the owner can read titles. Use descending order so that sorting
	// by raw values would put the hidden title first.
	query := records.Query{Fields: []string{}, Sort: []records.QuerySort{{Field: "name", Desc: true}}, Limit: 1, IncludeTotal: true}
	firstPage, err := repo.Query(ctx, actor, "Deal", query)
	if err != nil || len(firstPage.Items) != 1 || firstPage.Items[0].ID != private.ID || len(firstPage.Items[0].Values) != 0 || firstPage.Total == nil || *firstPage.Total != 2 || firstPage.NextCursor == "" {
		t.Fatalf("first authorized page: %+v %v", firstPage, err)
	}
	query.Cursor = firstPage.NextCursor
	secondPage, err := repo.Query(ctx, actor, "Deal", query)
	if err != nil || len(secondPage.Items) != 1 || secondPage.Items[0].ID != shared.ID || secondPage.NextCursor != "" {
		t.Fatalf("second authorized page: %+v %v", secondPage, err)
	}
	for _, term := range []string{"Shared", "Hidden"} {
		found, err := repo.Search(ctx, actor, records.Search{Search: term})
		if err != nil || len(found.Items) != 0 {
			t.Fatalf("searched inaccessible title: %+v %v", found, err)
		}
		grouped, err := repo.Search(ctx, actor, records.Search{Search: term, Group: "records", Object: "Deal"})
		if err != nil || len(grouped.Items) != 0 || grouped.Totals == nil || grouped.Totals.Records != 0 {
			t.Fatalf("inaccessible title influenced search total: %+v %v", grouped, err)
		}
	}
	count, err := repo.Query(ctx, actor, "Deal", records.Query{FilterText: `not name = "Hidden"`, CountOnly: true})
	if err != nil || count.Total == nil || *count.Total != 1 {
		t.Fatalf("hidden field influenced count: %+v %v", count, err)
	}
	rows, err := repo.List(ctx, actor, "Deal", records.ListOptions{Limit: 1})
	if err != nil || len(rows) != 1 || rows[0].ID != shared.ID {
		t.Fatalf("scope before limit: %#v %v", rows, err)
	}
	if _, ok := rows[0].Values["amountValue"]; ok || rows[0].Values["amountCurrency"] != "RUB" {
		t.Fatal("group attribute visibility", rows)
	}
	if _, ok := rows[0].Values["name"]; ok {
		t.Fatal("own field leaked to group scope", rows)
	}
	rows, err = repo.List(ctx, actor, "Deal", records.ListOptions{Limit: 1, Offset: 1})
	if err != nil || len(rows) != 1 || rows[0].ID != private.ID {
		t.Fatal(rows, err)
	}
	ownValues := rows[0].Values
	if ownValues["amountCurrency"] != "RUB" || ownValues["amountValue"] != "100.01" {
		t.Fatal("own row did not combine direct and group attribute grants", ownValues)
	}
	links := ownValues["peers"].([]any)
	// The link names are readable on this row. Its IDs are hidden, so even
	// the shared member cannot be opened. Masking must preserve link order.
	if !reflect.DeepEqual(links, []any{
		map[string]any{"name": "Shared", "canOpen": false},
		map[string]any{"name": "Hidden", "canOpen": false},
	}) {
		t.Fatal("expected non-navigable labels", links)
	}
	if _, err := repo.Get(ctx, actor, "Deal", hidden.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := repo.Update(ctx, actor, "Deal", private.ID, records.Change{Version: 1, Values: map[string]any{"amountCurrency": "USD", "amountValue": "1"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("protected member of compound write", err)
	}
	if _, err := repo.Update(ctx, actor, "Deal", shared.ID, records.Change{Version: shared.Version, Values: map[string]any{"amountValue": "1", "amountCurrency": "USD"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("cross-role field escalation", err)
	}
	if _, err := repo.Update(ctx, actor, "Deal", private.ID, records.Change{Version: private.Version, Values: map[string]any{"peers": []any{}}}); err == nil {
		t.Fatal("silently removed invisible target")
	}
	if _, err := repo.Update(ctx, actor, "Deal", shared.ID, records.Change{Version: shared.Version, Values: map[string]any{"name": "denied"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("update grant permitted a write to an unreadable title", err)
	}
	// A stored relationship whose identity is masked must not authorize implicit
	// connectivity between two otherwise readable, editable rows.
	_, err = repo.Update(ctx, actor, "Deal", private.ID, records.Change{Version: private.Version, Related: []records.Node{{Object: "Deal", ID: shared.ID, Version: shared.Version, Values: map[string]any{"memo": "implicit hidden link"}}}})
	if !errors.Is(err, records.ErrInvalid) || len(records.ValidationIssues(err)) > 0 {
		t.Fatal("hidden relationship exposed by graph save", err)
	}
	// Widen one role to all rows for name only. The other roles must retain
	// their own field grants without broadening them to unrelated rows.
	policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: own.ID, Action: "read", Scope: "all", Fields: []string{"name"}})
	put("Deal", policy)
	narrow, err := repo.Get(ctx, actor, "Deal", hidden.ID)
	if err != nil || len(narrow.Values) != 1 || narrow.Values["name"] != "Hidden" {
		t.Fatal(narrow, err)
	}
	if _, err = repo.Update(ctx, actor, "Deal", hidden.ID, records.Change{Version: hidden.Version, Values: map[string]any{"name": "no"}}); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("update outside scope", err)
	}
	if _, err = repo.Update(ctx, actor, "Deal", shared.ID, records.Change{Version: shared.Version, Values: map[string]any{"name": "ok"}}); err != nil {
		t.Fatal(err)
	}
	// Removing membership immediately removes only the inherited role.
	if _, err = repo.ChangeLink(ctx, admin, "Group", group.ID, "users", records.Ref{Object: "User", ID: id}, false, group.Version); err != nil {
		t.Fatal(err)
	}
	narrowed, err := repo.Get(ctx, actor, "Deal", shared.ID)
	if err != nil || len(narrowed.Values) != 1 {
		t.Fatal(narrowed, err)
	}
}

func TestCreateAndDeleteUseTheActualOwnershipRelation(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Request.json": {Data: []byte(`{"fields":{"group":{"type":"relation"},"entries":{"type":"relation_many"}},"relations":{"group":{"targets":["Group"]},"entries":{"targets":["Request"]}}}`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	refs := func(id string) []any { return []any{map[string]any{"id": id}} }
	makeRow := func(obj string, values map[string]any) records.Row {
		t.Helper()
		r, err := repo.Create(ctx, admin, obj, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	role := makeRow("Role", map[string]any{"name": "Staff", "key": "staff"})
	team := makeRow("Group", map[string]any{"name": "Staff", "roles": refs(role.ID), "users": refs(actor.SubjectID)})
	foreign := makeRow("Group", map[string]any{"name": "Other"})
	policy := records.ObjectACL{GroupField: "group", Grants: []records.RoleGrant{}}
	for _, act := range []string{"read", "create", "delete", "update", "relate", "assign"} {
		policy.Grants = append(policy.Grants, records.RoleGrant{Action: act, RoleID: role.ID, Scope: "group"})
	}
	if err = repo.publishACL(ctx, admin, "Request", policy); err != nil {
		t.Fatal(err)
	}
	if err = repo.publishACL(ctx, admin, "Group", records.ObjectACL{Grants: []records.RoleGrant{{Action: "read", RoleID: role.ID, Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	root, child := records.NewID(), records.NewID()
	cmd := records.Change{ID: root, Values: map[string]any{"name": "parent", "groupId": team.ID, "entries": refs(child)}, Related: []records.Node{{Object: "Request", ID: child, Values: map[string]any{"name": "child", "groupId": foreign.ID}}}}
	// Both new rows belong to their creator, even though the child was assigned
	// to a different group and the role contains only group-scoped grants.
	row, err := repo.Create(ctx, actor, "Request", cmd)
	if err != nil {
		t.Fatalf("creator could not save the graph: %v", err)
	}
	if saved, err := repo.Get(ctx, actor, "Request", child); err != nil || saved.Values["groupId"] != foreign.ID {
		t.Fatalf("child did not keep its assigned foreign group: %v, %v", saved, err)
	}
	// A non-creator who only shares the original group cannot transfer a
	// record away from that group and retain authority as its last editor.
	groupOnly := makeRow("Request", map[string]any{"name": "shared", "groupId": team.ID})
	if _, err = repo.Update(ctx, actor, "Request", groupOnly.ID, records.Change{Version: groupOnly.Version, Values: map[string]any{"groupId": foreign.ID}}); err == nil {
		t.Fatal("group member moved a foreign record outside their grant")
	}
	kept, err := repo.Get(ctx, actor, "Request", groupOnly.ID)
	if err != nil || kept.Version != groupOnly.Version || kept.Values["groupId"] != team.ID {
		t.Fatalf("denied change affected stored row: %v, %v", kept, err)
	}
	other := makeRow("Request", map[string]any{"name": "belongs elsewhere", "groupId": foreign.ID})
	if err = repo.Delete(ctx, actor, "Request", other.ID, other.Version); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("delete outside group", err)
	}
	if err = repo.Delete(ctx, actor, "Request", root, row.Version); err != nil {
		t.Fatal(err)
	}
}

func TestGraphAndSingleLinkRequireDistinctRelationOrAssignmentGrants(t *testing.T) {
	f, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"keeper":{"type":"relation"},"peer":{"type":"relation"}},"relations":{"keeper":{"targets":["User"]},"peer":{"targets":["Note"]}}}`)}})
	ctx := t.Context()
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role, err := f.Create(ctx, p, "Role", records.Change{Values: map[string]any{"name": "Writer", "key": "writer", "users": []any{map[string]any{"id": actor.SubjectID}}}})
	if err != nil {
		t.Fatal(err)
	}
	grant := func(action string) records.RoleGrant {
		return records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"}
	}
	policy := records.ObjectACL{OwnerField: "keeper", Grants: []records.RoleGrant{grant("read"), grant("create"), grant("update")}}
	if err := f.publishACL(ctx, p, "Note", policy); err != nil {
		t.Fatal(err)
	}
	if err := f.publishACL(ctx, p, "User", records.ObjectACL{Grants: []records.RoleGrant{grant("read")}}); err != nil {
		t.Fatal(err)
	}
	a, err := f.Create(ctx, actor, "Note", records.Change{Values: map[string]any{"name": "root"}})
	if err != nil {
		t.Fatal("scalar create denied", err)
	}
	b, err := f.Update(ctx, actor, "Note", a.ID, records.Change{Version: a.Version, Values: map[string]any{"name": "edited"}})
	if err != nil {
		t.Fatal("scalar update denied", err)
	}
	child := records.NewID()
	graph := records.Change{Version: b.Version, Values: map[string]any{"peerId": child}, Related: []records.Node{{Object: "Note", ID: child, Values: map[string]any{"name": "child", "keeperId": actor.SubjectID}}}}
	if _, err := f.Update(ctx, actor, "Note", a.ID, graph); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("graph changed an unrelated field without relate", err)
	}
	if _, err := f.Get(ctx, p, "Note", child); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("rejected graph leaked child", err)
	}
	user := records.Ref{Object: "User", ID: actor.SubjectID}
	if _, err := f.ChangeLink(ctx, actor, "Note", a.ID, "keeper", user, false, b.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("assignment no-op bypassed permission", err)
	}
	policy.Grants = append(policy.Grants, grant("relate"))
	if err := f.publishACL(ctx, p, "Note", policy); err != nil {
		t.Fatal(err)
	}
	if _, err := f.Update(ctx, actor, "Note", a.ID, graph); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("relate authorized assignment on a nested draft", err)
	}
	if _, err := f.Get(ctx, p, "Note", child); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("failed assignment committed new child", err)
	}
	policy.Grants[len(policy.Grants)-1] = grant("assign")
	if err := f.publishACL(ctx, p, "Note", policy); err != nil {
		t.Fatal(err)
	}
	updated, err := f.ChangeLink(ctx, actor, "Note", a.ID, "keeper", user, true, b.Version)
	if err != nil || updated.Values["keeperId"] != actor.SubjectID {
		t.Fatal("assign alone did not authorize ownership change", updated, err)
	}
	if _, err := f.ChangeLink(ctx, actor, "Note", a.ID, "peer", records.Ref{Object: "Note", ID: a.ID}, true, updated.Version); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("assign authorized an ordinary link", err)
	}
}

func TestInverseRelationNoOpRequiresPhysicalOwnerPermission(t *testing.T) {
	f, pool, p := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"contents":{"type":"relation_many"}},"relations":{"contents":{"targets":["Item"],"inverseOf":"box"}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"fields":{"box":{"type":"relation"}},"relations":{"box":{"targets":["Box"]}}}`)}})
	ctx := t.Context()
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role, err := f.Create(ctx, p, "Role", records.Change{Values: map[string]any{"name": "Box writer", "key": "box_writer", "users": []any{map[string]any{"id": actor.SubjectID}}}})
	if err != nil {
		t.Fatal(err)
	}
	grant := func(action string) records.RoleGrant {
		return records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"}
	}
	if err = f.publishACL(ctx, p, "Box", records.ObjectACL{Grants: []records.RoleGrant{grant("read"), grant("update"), grant("relate")}}); err != nil {
		t.Fatal(err)
	}
	if err = f.publishACL(ctx, p, "Item", records.ObjectACL{Grants: []records.RoleGrant{grant("read"), grant("update")}}); err != nil {
		t.Fatal(err)
	}
	box, err := f.Create(ctx, p, "Box", records.Change{Values: map[string]any{"name": "Box"}})
	if err != nil {
		t.Fatal(err)
	}
	item, err := f.Create(ctx, p, "Item", records.Change{Values: map[string]any{"name": "Item", "boxId": box.ID}})
	if err != nil {
		t.Fatal(err)
	}
	box, err = f.Get(ctx, p, "Box", box.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.ChangeLink(ctx, actor, "Box", box.ID, "contents", records.Ref{Object: "Item", ID: item.ID}, true, box.Version); !errors.Is(err, records.ErrForbidden) {
		t.Errorf("targeted inverse no-op omitted physical owner's relate permission: %v", err)
	}
	if _, err = f.Update(ctx, actor, "Box", box.ID, records.Change{Version: box.Version, Values: map[string]any{"contents": []any{map[string]any{"id": item.ID}}}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("whole endpoint replacement omitted physical owner's relate permission: %v", err)
	}
}

func TestRelationDisplayAndNavigation(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Customer.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)},
		"definition/objects/Order.json":    {Data: []byte(`{"fields":{"customer":{"type":"relation"},"buyer":{"type":"parent"},"customers":{"type":"relation_many"},"related":{"type":"parent_many"}},"relations":{"customer":{"targets":["Customer"]},"buyer":{"targets":["Customer","Order"]},"customers":{"targets":["Customer"]},"related":{"targets":["Customer","Order"]}}}`)},
	})
	actor, role := costActor(t, r, admin)
	makeCustomer := func(name, owner string) records.Row {
		return fCreate(t, r.RecordRepository, admin, "Customer", map[string]any{"name": name, "ownerId": owner})
	}
	closed := makeCustomer("Private", admin.SubjectID)
	open := makeCustomer("Mine", actor.SubjectID)
	order := fCreate(t, r.RecordRepository, admin, "Order", map[string]any{
		"name": "Test", "customerId": closed.ID, "buyerId": closed.ID, "buyerParentType": "Customer",
		"customers": []any{map[string]any{"id": closed.ID}, map[string]any{"id": open.ID}},
		"related":   []any{map[string]any{"id": closed.ID, "parentType": "Customer"}, map[string]any{"id": open.ID, "parentType": "Customer"}},
	})
	grant := func(object string, policy records.ObjectACL) {
		t.Helper()
		if err := r.publishACL(ctx, admin, object, policy); err != nil {
			t.Fatal(err)
		}
	}
	policy := records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role, Action: "read", Scope: "all"}, {RoleID: role, Action: "update", Scope: "all"}, {RoleID: role, Action: "relate", Scope: "all"},
	}}
	grant("Order", policy)
	// The target object is entirely unavailable. The relation endpoint must
	// only return the requested label and its own navigation hint.
	h := replayHTTP{recordhttp.Handler{Repository: r, Snapshot: r.snapshot}, actor}
	status, payload, err := h.execute(t, "GET", "/records/Order/"+order.ID+"/relations/customer", "", "")
	var result struct {
		Values map[string]any            `json:"values"`
		Access map[string]map[string]any `json:"relationAccess"`
	}
	if err != nil || status != 200 || json.Unmarshal([]byte(payload), &result) != nil ||
		!reflect.DeepEqual(result.Values, map[string]any{"customerName": "Private"}) ||
		!reflect.DeepEqual(result.Access, map[string]map[string]any{"customer": {"canOpen": false}}) {
		t.Fatalf("label-only response %d %s %v", status, payload, err)
	}
	grant("Customer", records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{{RoleID: role, Action: "read", Scope: "own"}}})
	page, err := r.Query(ctx, actor, "Order", records.Query{Fields: []string{"buyer", "customers", "related"}})
	if err != nil || len(page.Items) != 1 {
		t.Fatal(page, err)
	}
	row := page.Items[0]
	if access, ok := row.RelationAccess["buyer"]; !ok || access.CanOpen || len(row.RelationAccess) != 1 {
		t.Fatal("wrong singular access hints", row.RelationAccess)
	}
	if _, hasID := row.Values["buyerId"]; hasID || row.Values["buyerName"] != "Private" {
		t.Fatal(row)
	}
	if _, hasType := row.Values["buyerParentType"]; hasType {
		t.Fatal(row)
	}
	for _, field := range []string{"customers", "related"} {
		items := row.Values[field].([]any)
		if len(items) != 2 {
			t.Fatal(field, items)
		}
		byName := map[any]any{}
		for _, v := range items {
			m := v.(map[string]any)
			byName[m["name"]] = m
		}
		want := map[string]any{"id": open.ID, "name": "Mine", "canOpen": true}
		if field == "related" {
			want["parentType"] = "Customer"
		}
		if !reflect.DeepEqual(byName["Mine"], want) || !reflect.DeepEqual(byName["Private"], map[string]any{"name": "Private", "canOpen": false}) {
			t.Fatal(field, items)
		}
	}
	if _, err = r.Get(ctx, actor, "Customer", closed.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	changed, err := r.Update(ctx, actor, "Order", order.ID, records.Change{Version: order.Version, Values: map[string]any{"name": "Revised"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = r.Update(ctx, actor, "Order", order.ID, records.Change{Version: changed.Version, Values: map[string]any{"customers": []any{}}}); err == nil {
		t.Fatal("silently removed closed target")
	}
	_, err = r.ChangeLink(ctx, actor, "Order", order.ID, "customers", records.Ref{Object: "Customer", ID: open.ID}, false, changed.Version)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := r.Get(ctx, admin, "Order", order.ID)
	if err != nil || saved.Values["customerId"] != closed.ID || !reflect.DeepEqual(saved.Values["customers"], []any{map[string]any{"id": closed.ID, "name": "Private", "canOpen": true}}) {
		t.Fatal(saved, err)
	}
	policy.Grants[0].AttributeAccess = map[string]metadata.AccessLevel{"customerName": metadata.AccessNone, "customersNames": metadata.AccessNone}
	grant("Order", policy)
	redacted, err := r.Get(ctx, actor, "Order", order.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, shown := redacted.RelationAccess["customer"]; shown {
		t.Fatal("withheld label has a hint", redacted)
	}
	if _, shown := redacted.Values["customerName"]; shown || redacted.Values["customerId"] != nil || len(redacted.Values["customers"].([]any)) != 0 {
		t.Fatal(redacted)
	}
}

func relationGrants(t *testing.T, r *aclFixture, admin iam.Principal, roleID string) func(string, ...string) {
	ctx := t.Context()
	return func(object string, actions ...string) {
		t.Helper()
		var acl records.ObjectACL
		for _, action := range actions {
			acl.Grants = append(acl.Grants, records.RoleGrant{RoleID: roleID, Action: action, Scope: "all"})
		}
		if err := r.publishACL(ctx, admin, object, acl); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPolymorphicCreationRechecksAccessBeforeSave(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Order.json":   {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Project.json": {Data: []byte(`{"fields":{"lines":{"type":"relation_many"}},"relations":{"lines":{"targets":["Item"],"inverseOf":"owner"}}}`)},
		"definition/objects/Item.json":    {Data: []byte(`{"fields":{"owner":{"type":"parent"}},"relations":{"owner":{"targets":["Order","Project"]}}}`)},
	})
	type values = map[string]any
	actor := discussionMember(t, r, admin, "itemeditor")
	role := fCreate(t, r, admin, "Role", values{"name": "Item editor", "key": "item_editor", "users": []any{values{"id": actor.SubjectID}}})
	grant := relationGrants(t, r, admin, role.ID)
	grant("Order", "read", "create")
	grant("Project", "read", "create")
	grant("Item", "read", "update", "relate")
	source := fCreate(t, r, admin, "Item", values{"name": "Line"})
	id := records.NewID()
	change := records.Change{Version: source.Version, Values: values{"ownerId": id, "ownerParentType": "Project"},
		Related: []records.Node{{Object: "Project", ID: id, Values: values{"name": "Design"}}}}
	check := func(read, create []string) {
		t.Helper()
		view, err := r.RecordSchema(ctx, actor, "Item")
		field := view.Fields["owner"]
		if err != nil || !reflect.DeepEqual(field.Targets, read) || !reflect.DeepEqual(field.CreateTargets, create) {
			t.Fatalf("expected readable %v and creatable %v, got %+v: %v", read, create, field, err)
		}
	}
	reject := func() {
		t.Helper()
		if _, err := r.Update(ctx, actor, "Item", source.ID, change); !errors.Is(err, records.ErrForbidden) {
			t.Fatalf("expected denied linked create: %v", err)
		}
		if _, err := r.Get(ctx, admin, "Project", id); !errors.Is(err, records.ErrNotFound) {
			t.Fatal("committed unauthorized parent", err)
		}
		if row, err := r.Get(ctx, admin, "Item", source.ID); err != nil || row.Version != source.Version || row.Values["ownerId"] != nil {
			t.Fatal("changed the source after denied creation", row, err)
		}
	}
	both := []string{"Order", "Project"}
	check(both, both)
	grant("Project", "read")
	check(both, []string{"Order"})
	reject()
	grant("Project", "create")
	check([]string{"Order"}, []string{"Order"})
	reject()
	grant("Project", "read", "create")
	grant("Item", "read", "update")
	check(both, []string{})
	reject()
	grant("Item", "read", "update", "relate")
	row, err := r.Update(ctx, actor, "Item", source.ID, change)
	if err != nil || row.Values["ownerParentType"] != "Project" || row.Values["ownerId"] != id {
		t.Fatal(row, err)
	}
	project, err := r.Get(ctx, actor, "Project", id)
	if err != nil || !reflect.DeepEqual(project.Values["lines"], []any{values{"id": source.ID, "name": "Line", "canOpen": true}}) {
		t.Fatal("missing reverse membership", project, err)
	}
}

func TestInverseCreationChecksBothFields(t *testing.T) {
	for _, kind := range []string{"relation", "parent", "parent_many"} {
		t.Run(kind, func(t *testing.T) { checkInverseCreation(t, kind) })
	}
}

func checkInverseCreation(t *testing.T, kind string) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"box"}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"fields":{"box":{"type":"` + kind + `"}},"relations":{"box":{"targets":["Box"]}}}`)},
	})
	type values = map[string]any
	actor := discussionMember(t, r, admin, "boxeditor")
	role := fCreate(t, r, admin, "Role", values{"name": "Box editor", "key": "box_editor", "users": []any{values{"id": actor.SubjectID}}})
	grant := relationGrants(t, r, admin, role.ID)
	box := fCreate(t, r, admin, "Box", values{"name": "Box"})
	id := records.NewID()
	change := records.Change{Version: box.Version, Values: values{"items": []any{values{"id": id}}},
		Related: []records.Node{{Object: "Item", ID: id, Values: values{"name": "Item"}}}}
	grant("Box", "read", "update", "relate")
	for _, actions := range [][]string{{"read", "relate"}, {"read", "create"}, {"read", "create", "relate"}} {
		grant("Item", actions...)
		view, err := r.RecordSchema(ctx, actor, "Box")
		if err != nil {
			t.Fatal(err)
		}
		field := view.Fields["items"]
		if !reflect.DeepEqual(field.Targets, []string{"Item"}) {
			t.Fatalf("lost candidates for %v: %+v", actions, field)
		}
		if field.EditCreation {
			t.Fatal("offered metadata changes to an ordinary user")
		}
		if len(actions) < 3 {
			if !reflect.DeepEqual(field.CreateTargets, []string{}) {
				t.Errorf("offered creation without all grants %v: %+v", actions, field)
			}
			if _, err = r.Update(ctx, actor, "Box", box.ID, change); !errors.Is(err, records.ErrForbidden) {
				t.Fatalf("expected denied linked create with %v: %v", actions, err)
			}
			if _, err = r.Get(ctx, admin, "Item", id); !errors.Is(err, records.ErrNotFound) {
				t.Fatal("committed unauthorized child", err)
			}
			continue
		}
		if !reflect.DeepEqual(field.CreateTargets, []string{"Item"}) {
			t.Errorf("missing allowed target: %+v", field)
		}
		if _, err = r.Update(ctx, actor, "Box", box.ID, change); err != nil {
			t.Fatal(err)
		}
		linked, err := r.Get(ctx, actor, "Item", id)
		if err != nil {
			t.Fatal(err)
		}
		if kind == "parent_many" {
			members, _ := linked.Values["box"].([]any)
			if len(members) != 1 || members[0].(values)["id"] != box.ID || members[0].(values)["parentType"] != "Box" {
				t.Fatal(linked)
			}
		} else if linked.Values["boxId"] != box.ID || kind == "parent" && linked.Values["boxParentType"] != "Box" {
			t.Fatal(linked, err)
		}
	}
}
