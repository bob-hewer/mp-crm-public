package postgres

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func typeFixture() fstest.MapFS {
	return fstest.MapFS{
		"definition/objects/Activity.json": {Data: []byte(`{"fields":{"parent":{"type":"parent"},"links":{"type":"parent_many"},"related":{"type":"relation"},"items":{"type":"relation_many"}},"relations":{"parent":{"targets":["Order","Project","Payment"]},"links":{"targets":["Order","Project","Payment"]},"related":{"targets":["Activity"]},"items":{"targets":["Activity"]}}}`)},
		"definition/objects/Order.json":    {Data: []byte(`{"fields":{}}`)},
		"definition/objects/Project.json":  {Data: []byte(`{"fields":{}}`)},
		"definition/objects/Payment.json":  {Data: []byte(`{"fields":{}}`)},
	}
}

func TestObjectTypeFilter(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, typeFixture())

	order := fCreate(t, repo, p, "Order", map[string]any{"name": "A"})
	project := fCreate(t, repo, p, "Project", map[string]any{"name": "B"})
	a := fCreate(t, repo, p, "Activity", map[string]any{"name": "A", "parentId": order.ID, "parentParentType": "Order", "links": []any{map[string]any{"id": project.ID, "parentType": "Project"}}})
	b := fCreate(t, repo, p, "Activity", map[string]any{"name": "B", "parentId": project.ID, "parentParentType": "Project", "relatedId": a.ID, "items": []any{map[string]any{"id": a.ID}}})
	none := fCreate(t, repo, p, "Activity", map[string]any{"name": "null"})
	source := &records.QuerySource{Object: "Activity", ID: a.ID}
	check := func(raw string, s *records.QuerySource, want ...string) {
		t.Helper()
		q := records.Query{Source: s, IncludeTotal: true}
		if raw[0] == '{' {
			q.Filter = json.RawMessage(raw)
		} else {
			q.FilterText = raw
		}
		page, e := repo.Query(ctx, p, "Activity", q)
		if e != nil || len(page.Items) != len(want) || page.Total == nil || *page.Total != int64(len(want)) {
			t.Errorf("%s: got %+v err %v", raw, page, e)
			return
		}
		for _, r := range page.Items {
			if !slices.Contains(want, r.ID) {
				t.Errorf("%s unexpected %s", raw, r.ID)
			}
		}
	}
	check(`parentType == Order`, nil, a.ID)
	// More tests than the join budget must share a single identity join.
	check(strings.Repeat("parentType == Order and ", maxQueryJoins)+"parentParentType == Order", nil, a.ID)
	check(`parentParentType oneOf [Order,Project,Payment]`, nil, a.ID, b.ID)
	check(`{"field":"parentParentType","op":"oneOf","value":["Order","Payment"]}`, nil, a.ID)
	check(`related.parentParentType = "Order"`, nil, b.ID)
	check(`items.parentType contains Order`, nil, b.ID)
	check(`parentType oneOf $source.items.parentType`, &records.QuerySource{Object: "Activity", ID: b.ID}, a.ID)
	check(`parentType == Order and (parentParentType != Payment or parentType == Project)`, nil, a.ID)
	check(`linksParentTypes contains Project`, nil, a.ID)
	check(`linksParentTypes notContains "Project"`, nil, b.ID, none.ID)
	check(`parentType isNull`, nil, none.ID)
	check(`parent:Order isNull`, nil, none.ID)
	check(`links:Project isNull`, nil, b.ID, none.ID)
	check(`linksParentTypes isNull`, nil, b.ID, none.ID)
	view, err := repo.CreateView(ctx, p, "Activity", records.ViewSpec{
		Name: "Unassigned", Scope: records.PersonalView, SmartFilter: true,
		Filter: json.RawMessage(`{"op":"and","args":[{"field":"parent:Order","op":"isNull"},{"field":"links:Project","op":"isNull"}]}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	check(string(view.Filter), nil, none.ID)
	check(`parentType = $source.parentType`, source, a.ID)
	check(`parentType oneOf $source.linksParentTypes`, source, b.ID)
	check(`linksParentTypes contains $source.parentParentType`, &records.QuerySource{Object: "Activity", ID: b.ID}, a.ID)
	draft := &records.DraftView{ID: records.NewID(), Revision: 1, Values: map[string]any{"parentId": project.ID, "parentParentType": "Project"}}
	check(`parentType = $source.parentType`, &records.QuerySource{Object: "Activity", ID: draft.ID, DraftRevision: 1, Draft: draft}, b.ID)
	for _, raw := range []string{`related.related.parentType == Order`, `parentType = "User"`, `parentType oneOf ["Order","Unknown"]`, `parentType contains "Order"`, `parentType > "Order"`, `parentType = name`, `linksParentTypes contains "User"`} {
		if _, e := repo.Query(ctx, p, "Activity", records.Query{FilterText: raw}); !errors.Is(e, records.ErrInvalid) {
			t.Errorf("accepted %s: %v", raw, e)
		}
	}
}
func TestObjectTypeVisibility(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := aclRecordFixture(t, typeFixture())
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, e := accounts.IssueRecordKey(ctx, p, "Client", []string{iam.RecordReadScope})
	if e != nil {
		t.Fatal(e)
	}
	actor, e := accounts.AuthenticateKey(ctx, key.Token)
	if e != nil {
		t.Fatal(e)
	}

	role := fCreate(t, repo, p, "Role", map[string]any{"name": "Seller", "key": "seller", "users": []any{map[string]any{"id": actor.SubjectID}}})
	for _, obj := range []string{"Activity", "Order", "Project"} {
		scope := "all"
		if obj == "Project" {
			scope = "own"
		}
		if e := repo.publishACL(ctx, p, obj, records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: scope}}}); e != nil {
			t.Fatal(e)
		}
	}
	var hidden []string
	for _, obj := range []string{"Project", "Payment"} {
		target := fCreate(t, repo, p, obj, map[string]any{"name": obj})
		activity := fCreate(t, repo, p, "Activity", map[string]any{"name": obj, "parentId": target.ID, "parentParentType": obj})
		hidden = append(hidden, activity.ID)
	}
	for _, raw := range []string{`not parentType = "Order"`, `parentType isNull`, `parentType notOneOf ["Order"]`, `parentType = "Project"`} {
		page, e := repo.Query(ctx, actor, "Activity", records.Query{FilterText: raw})
		if e != nil || len(page.Items) > 0 {
			t.Errorf("%s: %v %v", raw, page, e)
		}
	}
	if _, e := repo.Query(ctx, actor, "Activity", records.Query{FilterText: `parentType = "Payment"`}); !errors.Is(e, records.ErrInvalid) {
		t.Errorf("closed type: %v", e)
	}
	fCreate(t, repo, p, "Activity", map[string]any{"name": "unassigned"})
	for _, id := range hidden {
		page, err := repo.Query(ctx, actor, "Activity", records.Query{FilterText: "parentType = $source.parentType", Source: &records.QuerySource{Object: "Activity", ID: id}})
		if err != nil || len(page.Items) != 0 {
			t.Errorf("hidden source must not match blank: %+v %v", page, err)
		}
	}
	view, e := repo.RecordSchema(ctx, actor, "Activity")
	if e != nil {
		t.Fatal(e)
	}
	for key, op := range map[string]string{"parent": "oneOf", "links": "contains"} {
		field := view.Fields[key]
		if slices.Contains(field.Targets, "Payment") {
			t.Fatal(field)
		}
		id := slices.IndexFunc(field.Attributes, func(a records.AttributeDescription) bool { return a.Role == "id" })
		if id < 0 || !slices.Equal(field.Attributes[id].Operators, []string{"has", "isNull"}) {
			t.Errorf("missing link operators: %+v", field)
		}
		i := slices.IndexFunc(field.Attributes, func(a records.AttributeDescription) bool { return a.Role == "type" })
		if i < 0 || !slices.Contains(field.Attributes[i].Operators, op) || !slices.Equal(field.Attributes[i].FilterTargets, field.Targets) || len(field.Attributes[i].FilterTargets) != 2 {
			t.Errorf("schema: %+v", field)
		}
	}
}
func TestObjectTypeRule(t *testing.T) {
	files := typeFixture()
	files["definition/objects/Note.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"owner":{"type":"parent"},"note":{"type":"short_text","settings":{"rules":{"required":[{"field":"ownerParentType","op":"oneOf","value":["Order","Payment"]}]}}}},"relations":{"owner":{"targets":["Order","Payment"]}}}`)}
	ctx := t.Context()
	repo, _, p := recordFixture(t, files)
	order, e := repo.Create(ctx, p, "Order", records.Change{Values: map[string]any{"name": "A"}})
	if e != nil {
		t.Fatal(e)
	}
	n := records.Node{Object: "Note", ID: records.NewID(), Values: map[string]any{"name": "N", "ownerId": order.ID, "ownerParentType": "Order"}}
	state, e := repo.DraftRuleStates(ctx, p, n, nil)
	if e != nil || state["note"].Required == nil || !*state["note"].Required {
		t.Fatal(state, e)
	}
	_, e = repo.Create(ctx, p, "Note", records.Change{ID: n.ID, Values: n.Values})
	expectDynamicIssue(t, e, "note", "required")
}

func TestRelationLabelOnlySchema(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Activity.json": {Data: []byte(`{"fields":{
		  "customer":{"type":"relation","settings":{"label":"Customer","allowCreateRelation":true,"rules":{"visible":[{"field":"name","op":"eq","value":"Public"}]}}},
		  "links":{"type":"parent_many"},
		  "private":{"type":"relation"},
		  "noLabel":{"type":"relation_many"},
		  "internal":{"type":"relation"}
		},"relations":{
		  "customer":{"targets":["Customer"]},"links":{"targets":["Customer","Internal"]},
		  "private":{"targets":["Customer"]},"noLabel":{"targets":["Customer"]},"internal":{"targets":["Internal"]}
		}}`)},
		"definition/objects/Customer.json": {Data: []byte(`{"fields":{}}`)},
		"definition/objects/Internal.json": {Data: []byte(`{"fields":{"name":{"type":"short_text","settings":{"api":{"read":false}}}}}`)},
	})
	actor, role := costActor(t, repo, admin)
	acl := records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"private": metadata.AccessNone},
			AttributeAccess: map[string]metadata.AccessLevel{"noLabelNames": metadata.AccessNone, "linksNames": metadata.AccessOwn}},
		{RoleID: role, Action: "create", Scope: "all"},
		{RoleID: role, Action: "update", Scope: "all"},
		{RoleID: role, Action: "relate", Scope: "all"},
	}}
	if err := repo.publishACL(ctx, admin, "Activity", acl); err != nil {
		t.Fatal(err)
	}
	schema, err := repo.RecordSchema(ctx, actor, "Activity")
	if err != nil {
		t.Fatal(err)
	}
	for key, label := range map[string]string{"customer": "customerName", "links": "linksNames"} {
		field := schema.Fields[key]
		if field.Create || field.Update || field.Multiple != (key == "links") || len(field.Targets) != 0 || len(field.Rules) != 0 || field.Settings["allowCreateRelation"] != nil || len(field.Attributes) != 1 {
			t.Errorf("%s should only describe a read-only label: %+v", key, field)
			continue
		}
		a := field.Attributes[0]
		if a.Role != "name" || a.Key != label || a.Sortable || len(a.Operators) != 0 || len(a.FilterTargets) != 0 {
			t.Errorf("unexpected label attribute for %s: %+v", key, a)
		}
	}
	if got := string(schema.Fields["customer"].Settings["label"]); got != `"Customer"` {
		t.Errorf("field label = %q", got)
	}
	for _, key := range []string{"private", "noLabel", "internal"} {
		if field, ok := schema.Fields[key]; ok {
			t.Errorf("unexpected %s in schema: %+v", key, field)
		}
	}
}

// A one-sided multi-link must keep the submitted order even when the
// members have different concrete types or point back to the same object.
func TestRelationOrderPolymorphicAndSelf(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, typeFixture())
	makeRow := func(object, name string) records.Row {
		t.Helper()
		return fCreate(t, repo, p, object, map[string]any{"name": name})
	}
	a, b := makeRow("Activity", "first"), makeRow("Activity", "second")
	order, project := makeRow("Order", "order"), makeRow("Project", "project")
	root := makeRow("Activity", "root")
	links := []any{map[string]any{"id": project.ID, "parentType": "Project"}, map[string]any{"id": order.ID, "parentType": "Order"}}
	items := []any{map[string]any{"id": b.ID}, map[string]any{"id": a.ID}}
	for _, field := range []string{"both", "links", "items"} {
		change := map[string]any{"links": links, "items": items}
		if field != "both" {
			slices.Reverse(change[field].([]any))
			change = map[string]any{field: change[field]}
		}
		if _, err := repo.Update(ctx, p, "Activity", root.ID, records.Change{Version: root.Version, Values: change}); err != nil {
			t.Fatal(field, err)
		}
		var err error
		root, err = repo.Get(ctx, p, "Activity", root.ID)
		if err != nil {
			t.Fatal(err)
		}
		for key, want := range map[string][]any{"links": links, "items": items} {
			got, _ := root.Values[key].([]any)
			if len(got) != len(want) {
				t.Fatalf("after %s, %s: %v", field, key, got)
			}
			for i, item := range want {
				for attr, value := range item.(map[string]any) {
					if got[i].(map[string]any)[attr] != value {
						t.Fatalf("after %s, %s: want %v, got %v", field, key, want, got)
					}
				}
			}
		}
	}
}
