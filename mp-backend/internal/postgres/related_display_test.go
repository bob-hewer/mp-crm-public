package postgres

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestRelatedDisplayFields(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Order.json":  {Data: []byte(`{"fields":{"buyer":{"type":"relation"},"payer":{"type":"relation"},"others":{"type":"relation_many"}},"relations":{"buyer":{"targets":["Client"]},"payer":{"targets":["Client"]},"others":{"targets":["Client"]}}}`)},
		"definition/objects/Client.json": {Data: []byte(`{"fields":{"phone":{"type":"phone"},"contacts":{"type":"multi_contact"},"address":{"type":"short_text","settings":{"protected":true}},"hidden":{"type":"short_text","settings":{"hidden":true}},"cost":{"type":"currency"},"office":{"type":"relation"},"caption":{"type":"expression","settings":{"expressionTemplate":{"source":"{name}"}}}},"relations":{"office":{"targets":["Office"]}}}`)},
		"definition/objects/Office.json": {Data: []byte(`{"fields":{"city":{"type":"short_text"},"origin":{"type":"relation"}},"relations":{"origin":{"targets":["Order"]}}}`)},
	})
	actor := discussionMember(t, repo, admin, "staff@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Staff", "key": "staff", "users": []any{map[string]any{"id": actor.SubjectID}}})
	grant := func(object string, g records.RoleGrant) {
		t.Helper()
		g.RoleID = role.ID
		g.Action = "read"
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{g}}); err != nil {
			t.Fatal(err)
		}
	}
	grant("Order", records.RoleGrant{Scope: "all"})
	grant("Client", records.RoleGrant{Scope: "all", AttributeAccess: map[string]metadata.AccessLevel{"costCurrency": metadata.AccessNone, "contactsLabel": metadata.AccessNone}})
	grant("Office", records.RoleGrant{Scope: "all"})
	office := fCreate(t, repo, admin, "Office", map[string]any{"name": "North", "city": "Berlin"})
	client := fCreate(t, repo, admin, "Client", map[string]any{"name": "First", "phone": "+4915112345678", "officeId": office.ID, "address": "private", "contacts": []any{map[string]any{"kind": "email", "value": "buyer@example.com", "label": "work"}}, "costValue": "5.25", "costCurrency": "USD"})
	order := fCreate(t, repo, admin, "Order", map[string]any{"name": "Order", "buyerId": client.ID, "payerId": client.ID})
	paths := []string{"buyer.phone", "buyer.office.city", "buyer.cost", "buyer.caption", "payer.phone"}
	get := func() records.Row {
		t.Helper()
		row, err := repo.GetWithImages(ctx, actor, "Order", order.ID, records.ImageOptions{}, paths...)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	check := func(values map[string]any) {
		t.Helper()
		if len(values) != 5 || values["buyer.phone"] != "+4915112345678" || values["buyer.office.city"] != "Berlin" || values["payer.phone"] != values["buyer.phone"] || values["buyer.costValue"] != "5.25" || values["buyer.caption"] != "First" {
			t.Fatal("related values", values)
		}
	}
	check(get().RelatedValues)
	schema, err := repo.EditorPage(ctx, actor, "Order", "", []string{"name"}, "", paths...)
	if err != nil || len(schema.Schema.Fields) != 1 || len(schema.Schema.RelatedFields) != 5 {
		t.Fatal(schema, err)
	}
	cost := schema.Schema.RelatedFields["buyer.cost"]
	if cost.Create || cost.Update || len(cost.Attributes) != 1 || cost.Attributes[0].Key != "buyer.costValue" || cost.Attributes[0].Sortable || len(cost.Attributes[0].Operators) > 0 || schema.Schema.RelatedFields["buyer.caption"].Program != nil {
		t.Fatal(cost)
	}
	cached, err := repo.EditorPage(ctx, actor, "Order", "", []string{"name"}, schema.ETag, paths...)
	if err != nil || !cached.Unchanged {
		t.Fatal(cached, err)
	}
	changed, err := repo.EditorPage(ctx, actor, "Order", "", []string{"name"}, schema.ETag, "buyer.phone")
	if err != nil || changed.Unchanged || len(changed.Schema.RelatedFields) != 1 {
		t.Fatal(changed, err)
	}
	for _, p := range [][]string{{"others.name"}, {"buyer.office.origin.name"}, {"buyer.phone", "buyer.phone"}, {"buyer..phone"}, {"name"}, {"buyer.office.origin"}, {"buyer.nope"}} {
		if _, err := repo.Query(ctx, actor, "Order", records.Query{RelatedFields: p}); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("path %q: %v", p, err)
		}
	}
	for _, p := range []string{"buyer.address", "buyer.hidden"} {
		view, err := repo.EditorPage(ctx, actor, "Order", "", nil, "", p)
		if err != nil || len(view.Schema.RelatedFields) != 0 {
			t.Fatal(p, view, err)
		}
		row, err := repo.GetWithImages(ctx, actor, "Order", order.ID, records.ImageOptions{}, p)
		if err != nil || len(row.RelatedValues) != 0 {
			t.Fatal(p, row, err)
		}
	}
	r, tr := costReader(t, repo.RecordRepository, pool)
	q := records.Query{Fields: []string{"name"}, RelatedFields: paths, Limit: 100}
	for _, count := range []int{1, 20} {
		for i := 1; i < count; i++ {
			fCreate(t, repo, admin, "Order", map[string]any{"name": fmt.Sprint(i), "buyerId": client.ID, "payerId": client.ID})
		}
		tr.n.Store(0)
		page, err := r.Query(ctx, actor, "Order", q)
		if err != nil || len(page.Items) != count {
			t.Fatal(err, len(page.Items))
		}
		if n := tr.n.Load(); n > 14 {
			t.Fatalf("expected batched links and two projection levels, got %d calls", n)
		}
		for _, row := range page.Items {
			check(row.RelatedValues)
			if len(row.Values) != 1 || len(row.RelationAccess) != 0 {
				t.Fatal("transport leaked traversal keys", row)
			}
		}
	}
	if err := repo.publishACL(ctx, admin, "Order", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "create", Scope: "all"}, {RoleID: role.ID, Action: "read", Scope: "all"},
	}}); err != nil {
		t.Fatal(err)
	}
	draft := records.Node{Object: "Order", ID: records.NewID(), Values: map[string]any{"buyerId": client.ID}}
	view, err := repo.ProjectDraft(ctx, actor, draft, nil, nil, "buyer.contacts", "buyer.address", "buyer.hidden")
	contacts, ok := view.RelatedValues["buyer.contacts"].([]any)
	if err != nil || len(view.RelatedValues) != 1 || !ok || len(contacts) != 1 {
		t.Fatal("draft contact projection", view, err)
	}
	item, ok := contacts[0].(map[string]any)
	if !ok || len(item) != 2 || item["value"] != "buyer@example.com" || item["kind"] != "email" {
		t.Fatal(item)
	}
	grant("Office", records.RoleGrant{Scope: "own"})
	row := get()
	if _, present := row.RelatedValues["buyer.office.city"]; present || row.RelatedValues["buyer.phone"] == nil {
		t.Fatal(row)
	}
	grant("Client", records.RoleGrant{Scope: "own"})
	view, err = repo.ProjectDraft(ctx, actor, draft, nil, nil, "buyer.contacts", "buyer.phone", "buyer.office.city")
	if err != nil || len(view.RelatedValues) != 0 {
		t.Fatal("draft kept closed target", view, err)
	}
	row = get()
	if len(row.RelatedValues) != 0 || row.Values["buyerName"] != "First" || row.RelationAccess["buyer"].CanOpen {
		t.Fatal(row)
	}
	grant("Client", records.RoleGrant{Scope: "all"})
	grant("Order", records.RoleGrant{Scope: "all", AttributeAccess: map[string]metadata.AccessLevel{"buyerId": metadata.AccessNone}})
	row = get()
	if len(row.RelatedValues) != 1 || row.RelatedValues["payer.phone"] == nil {
		t.Fatal(row)
	}
}

func TestDraftRelatedDisplayFields(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Order.json":  {Data: []byte(`{"fields":{"buyer":{"type":"relation"},"payer":{"type":"relation"}},"relations":{"buyer":{"targets":["Client"]},"payer":{"targets":["Client"]}}}`)},
		"definition/objects/Client.json": {Data: []byte(`{"fields":{"phone":{"type":"phone"},"contacts":{"type":"multi_contact"},"office":{"type":"relation"},"caption":{"type":"expression","settings":{"expressionTemplate":{"source":"{name}"}}}},"relations":{"office":{"targets":["Office"]}}}`)},
		"definition/objects/Office.json": {Data: []byte(`{"fields":{"city":{"type":"short_text"},"clients":{"type":"relation_many"}},"relations":{"clients":{"targets":["Client"],"inverseOf":"office"}}}`)},
	})
	office := fCreate(t, repo, admin, "Office", map[string]any{"name": "Office", "city": "Brno"})
	client := records.Node{Object: "Client", ID: records.NewID(), Values: map[string]any{"name": "Draft", "phone": "+420601123456", "officeId": office.ID}}
	root := records.Node{Object: "Order", ID: records.NewID(), Values: map[string]any{"name": "Order", "buyerId": client.ID}}
	project := func(related ...records.Node) map[string]any {
		t.Helper()
		view, err := repo.ProjectDraft(ctx, admin, root, related, nil, "buyer.phone", "buyer.office.city", "buyer.caption")
		if err != nil {
			t.Fatal(err)
		}
		return view.RelatedValues
	}
	if v := project(client); v["buyer.phone"] != "+420601123456" || v["buyer.office.city"] != "Brno" || v["buyer.caption"] != "Draft" {
		t.Fatal(v)
	}
	draftOffice := records.Node{Object: "Office", ID: records.NewID(), Values: map[string]any{"name": "South", "city": "Prague"}}
	view, err := repo.ProjectDraft(ctx, admin, root, []records.Node{client}, nil, "buyer.contacts")
	if entries, ok := view.RelatedValues["buyer.contacts"].([]any); err != nil || !ok || len(entries) != 0 {
		t.Fatal(view, err)
	}
	client.Values["officeId"] = draftOffice.ID
	if v := project(client, draftOffice); v["buyer.office.city"] != "Prague" {
		t.Fatal(v)
	}
	saved := fCreate(t, repo, admin, "Client", map[string]any{"name": "Persisted", "officeId": office.ID})
	root.Values["buyerId"] = saved.ID
	v := project()
	if value, present := v["buyer.phone"]; !present || value != nil || v["buyer.office.city"] != "Brno" || v["buyer.caption"] != "Persisted" {
		t.Fatal(v)
	}
	unassigned := fCreate(t, repo, admin, "Client", map[string]any{"name": "No office"})
	root.Values["buyerId"] = unassigned.ID
	draftOffice.Values["clients"] = []any{map[string]any{"id": unassigned.ID}}
	if values := project(draftOffice); values["buyer.office.city"] != "Prague" {
		t.Fatal("missed pending inverse link", values)
	}
	root.Values["buyerId"] = saved.ID
	another := fCreate(t, repo, admin, "Client", map[string]any{"name": "Other", "officeId": office.ID})
	root.Values["payerId"] = another.ID
	reader, tr := costReader(t, repo, pool)
	for _, paths := range [][]string{{"buyer.office.city"}, {"buyer.phone", "buyer.office.city", "payer.office.city", "payer.caption"}} {
		tr.n.Store(0)
		view, err := reader.ProjectDraft(ctx, admin, root, nil, nil, paths...)
		if err != nil || len(view.RelatedValues) != len(paths) || view.RelatedValues["buyer.office.city"] != "Brno" {
			t.Fatal(view, err)
		}
		t.Logf("%d paths in draft, %d SQL", len(paths), tr.n.Load())
		if n := tr.n.Load(); n > 11 {
			t.Fatalf("draft linked reads not batched: %d statements for %d paths", n, len(paths))
		}
	}
}

func TestRelatedDisplayFieldsCycleAndPageBudget(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{"body":{"type":"long_text"},"parent":{"type":"relation"}},"relations":{"parent":{"targets":["Note"]}}}`)},
	})
	body := strings.Repeat("x", 256*1024)
	parent := fCreate(t, repo, admin, "Note", map[string]any{"name": "Parent", "body": body})
	var child records.Row
	for i := range 16 {
		child = fCreate(t, repo, admin, "Note", map[string]any{"name": fmt.Sprintf("Child %d", i), "parentId": parent.ID})
	}
	_, err := repo.Update(ctx, admin, "Note", parent.ID, records.Change{Version: parent.Version, Values: map[string]any{"parentId": child.ID}})
	if err != nil {
		t.Fatal(err)
	}
	q := records.Query{Fields: []string{}, RelatedFields: []string{"parent.body", "parent.parent.name"}, Search: "Child", Sort: []records.QuerySort{{Field: "name"}}, Limit: 20}
	reader, tr := costReader(t, repo, pool)
	page, err := reader.Query(ctx, admin, "Note", q)
	if err != nil || len(page.Items) != 15 || page.NextCursor == "" {
		t.Fatal("expected a short page", len(page.Items), err)
	}
	if tr.hydrated != 1 {
		t.Fatalf("read a shared parent body %d times within one page", tr.hydrated)
	}
	q.Cursor = page.NextCursor
	tail, err := reader.Query(ctx, admin, "Note", q)
	if err != nil || len(tail.Items) != 1 || tail.NextCursor != "" {
		t.Fatal("unexpected continuation", len(tail.Items), err)
	}
	if tr.hydrated != 2 {
		t.Fatalf("each new page must recheck the parent, read count %d", tr.hydrated)
	}
	var cycles int
	for _, row := range append(page.Items, tail.Items...) {
		if len(row.Values) != 0 || row.RelatedValues["parent.body"] != body {
			t.Fatal("incomplete projection", row.ID)
		}
		name, ok := row.RelatedValues["parent.parent.name"]
		if row.ID == child.ID {
			cycles++
			if ok {
				t.Fatal("revisited root")
			}
		} else if name != child.Values["name"] {
			t.Fatal("stopped at another record of the same type", name)
		}
	}
	if cycles != 1 {
		t.Fatal("missing cycle")
	}
	q.RelatedFields = []string{"parent.name"}
	if _, err := repo.Query(ctx, admin, "Note", q); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("cursor ignored changed paths", err)
	}
}

func TestRelatedDisplayFieldsSparse(t *testing.T) {
	var batch displayBatch
	for i := range 30 {
		batch.add(displayRequest{path: &displayPath{field: fmt.Sprintf("column%d", i)}, ref: records.Ref{Object: "Client", ID: records.NewID()}}, 1)
	}
	count := 0
	for _, part := range batch.split(1) {
		if len(part.fields) > 8 || len(part.fields) != len(part.ids) {
			t.Fatal("sparse batch overfetch", len(part.fields), len(part.ids))
		}
		for _, req := range part.requests {
			if !part.fields[req.path.field] || !part.ids[req.ref.ID] {
				t.Fatal("misrouted field")
			}
			count++
		}
	}
	if count != 30 {
		t.Fatal(count)
	}
}
