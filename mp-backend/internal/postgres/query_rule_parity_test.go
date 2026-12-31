package postgres

import (
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

// Keep the picker, draft preview and commit on the exact same published tree.
// Testing the SQL and rule executors separately can miss input binding errors.
func TestCandidateRuleParity(t *testing.T) {
	const personID = "1eaa6e66-fffe-4297-8403-88dcce460ea2"
	const has = `{"field":"members","op":"has","value":"` + personID + `"}`
	const count = `{"expr":"COUNT({members})","op":"gt","value":"0"}`
	const missing = `{"field":"owner:Company.name","op":"isNull"}`
	const notMissing = `{"op":"not","args":[` + missing + `]}`
	const noChildren = `{"expr":"COUNT({owner:Company.children})","op":"eq","value":"0"}`
	for _, tc := range []struct {
		name, condition string
		matches         bool
	}{
		{"match_type", `{"field":"ownerParentType","op":"oneOf","value":["Person","Company"]}`, true},
		{"exclude_type", `{"field":"ownerParentType","op":"eq","value":"Company"}`, false},
		{"nested_count_and_member", `{"op":"and","args":[` + count + `,{"op":"or","args":[` + missing + `,` + has + `]}]}`, true},
		{"member_and_count", has + "," + count, true},
		{"count_and_member", count + "," + has, true},
		{"empty_collection", `{"field":"members","op":"isNull"}`, false},
		{"nonempty_and_member", `{"op":"not","args":[{"field":"members","op":"isNull"}]},` + has, true},
		{"single_and_member", `{"op":"not","args":[{"field":"owner:Person","op":"isNull"}]},{"field":"owner:Person","op":"has","value":"` + personID + `"}`, true},
		{"mismatched_single", `{"field":"owner:Company","op":"isNull"}`, false},
		{"mismatched_single_negated", `{"op":"not","args":[{"field":"owner:Company","op":"isNull"}]}`, false},
		{"mismatched_single_not_has", `{"op":"not","args":[{"field":"owner:Company","op":"has","value":"` + personID + `"}]}`, false},
		{"wrong_type_is_not_blank", missing, false},
		{"wrong_type_is_not_present", notMissing, false},
		{"wrong_type_is_not_empty", noChildren, false},
		{"independent_branch", `{"op":"or","args":[` + missing + `,` + has + `]}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			repo, _, p := recordFixture(t, fstest.MapFS{
				"definition/objects/Batch.json":   {Data: []byte(`{"fields":{"offer":{"type":"relation","settings":{"filters":{"Offer":[` + tc.condition + `]}}}},"relations":{"offer":{"targets":["Offer"]}}}`)},
				"definition/objects/Offer.json":   {Data: []byte(`{"fields":{"owner":{"type":"parent"},"members":{"type":"relation_many"}},"relations":{"owner":{"targets":["Company","Person"]},"members":{"targets":["Person"]}}}`)},
				"definition/objects/Company.json": {Data: []byte(`{"fields":{"children":{"type":"relation_many"}},"relations":{"children":{"targets":["Person"]}}}`)},
				"definition/objects/Person.json":  {Data: []byte(`{"fields":{}}`)},
			})
			person, e := repo.Create(ctx, p, "Person", records.Change{ID: personID, Values: map[string]any{"name": "P"}})
			if e != nil {
				t.Fatal(e)
			}
			offer, e := repo.Create(ctx, p, "Offer", records.Change{Values: map[string]any{"name": "offer", "ownerId": person.ID, "ownerParentType": "Person", "members": []any{map[string]any{"id": person.ID}}}})
			if e != nil {
				t.Fatal(e)
			}
			id := records.NewID()
			draft := &records.DraftView{ID: id, Revision: 1, Values: map[string]any{"name": "batch"}}
			page, e := repo.Query(ctx, p, "Offer", records.Query{CandidateField: "offer", Source: &records.QuerySource{Object: "Batch", ID: id, DraftRevision: 1, Draft: draft}})
			if e != nil || (len(page.Items) == 1) != tc.matches {
				t.Fatal(page, e)
			}
			node := records.Node{Object: "Batch", ID: id, Values: map[string]any{"name": "batch", "offerId": offer.ID}}
			issues, e := repo.PreviewDraft(ctx, p, node, nil, map[records.Ref]map[string]any{{Object: "Batch", ID: id}: node.Values})
			if e != nil || tc.matches && len(issues) > 0 || !tc.matches && (len(issues) != 1 || issues[0].Code != "relation_filtered") {
				t.Errorf("preview: %v %v", issues, e)
			}
			_, e = repo.Create(ctx, p, "Batch", records.Change{ID: id, Values: node.Values})
			if !tc.matches {
				expectDynamicIssue(t, e, "offer", "relation_filtered")
			} else if e != nil {
				t.Fatal(e)
			}
		})
	}
}

func TestSourcePolymorphicGuard(t *testing.T) {
	const projected = `{"op":"and","args":[
		{"expr":"COUNTBLANK({items.owner:Company.name})","op":"eq","value":"1"},
		{"field":"items.owner:Company.name","op":"notContains","value":"P"}
	]}`
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Offer.json": {Data: []byte(`{"fields":{
	    "owner":{"type":"parent"},
	    "items":{"type":"relation_many"},
	    "badge":{"type":"short_text","settings":{"rules":{"visible":[` + projected + `]}}}
	},"relations":{"owner":{"targets":["Company","Person"]},"items":{"targets":["Offer"]}}}`)},
		"definition/objects/Company.json": {Data: []byte(`{"fields":{"children":{"type":"relation_many"}},"relations":{"children":{"targets":["Person"]}}}`)},
		"definition/objects/Person.json":  {Data: []byte(`{"fields":{}}`)},
	})
	person := fCreate(t, repo, p, "Person", map[string]any{"name": "P"})
	values := map[string]any{"name": "offer", "ownerId": person.ID, "ownerParentType": "Person"}
	offer := fCreate(t, repo, p, "Offer", values)
	blank := fCreate(t, repo, p, "Offer", map[string]any{"name": "blank"})
	id := records.NewID()
	stored := &records.QuerySource{Object: "Offer", ID: offer.ID}
	draft := &records.QuerySource{Object: "Offer", ID: id, DraftRevision: 1, Draft: &records.DraftView{ID: id, Revision: 1, Values: values}}
	missing := &records.QuerySource{Object: "Offer", ID: blank.ID}
	for _, tc := range []struct {
		filter       string
		wrong, empty int
	}{
		{`{"expr":"{$source.owner:Company.name}","op":"isNull"}`, 0, 2},
		{`{"op":"not","args":[{"field":"name","op":"eq","value":{"source":"owner:Company.name"}}]}`, 0, 2},
		{`{"expr":"COUNT({$source.owner:Company.children})","op":"eq","value":"0"}`, 0, 2},
		{`{"op":"or","args":[{"expr":"{$source.owner:Company.name}","op":"isNull"},{"field":"name","op":"eq","value":"offer"}]}`, 1, 2},
	} {
		for _, source := range []*records.QuerySource{stored, draft, missing} {
			want := tc.wrong
			if source == missing {
				want = tc.empty
			}
			page, err := repo.Query(ctx, p, "Offer", records.Query{Filter: []byte(tc.filter), Source: source})
			if err != nil || len(page.Items) != want {
				t.Errorf("%s (source %+v): got %d, want %d, err=%v", tc.filter, source, len(page.Items), want, err)
			}
		}
	}

	// A mismatched type after the collection hop excludes just that
	// member. Only the missing link contributes a blank.
	parent := map[string]any{"name": "group", "items": []any{map[string]any{"id": offer.ID}, map[string]any{"id": blank.ID}}}
	group := fCreate(t, repo, p, "Offer", parent)
	detail, err := repo.Get(ctx, p, "Offer", group.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Matching the rule flips the default visibility to hidden.
	if visible := detail.RuleStates["badge"].Visible; visible == nil || *visible {
		t.Errorf("wrong projected values in rule: %+v", detail.RuleStates)
	}
	page, err := repo.Query(ctx, p, "Offer", records.Query{Filter: []byte(projected)})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != group.ID {
		t.Errorf("wrong projected values on candidate: %+v %v", page, err)
	}
	for _, source := range []*records.QuerySource{
		{Object: "Offer", ID: group.ID},
		{Object: "Offer", ID: id, DraftRevision: 1, Draft: &records.DraftView{ID: id, Revision: 1, Values: parent}},
	} {
		page, err := repo.Query(ctx, p, "Offer", records.Query{Source: source, Filter: []byte(`{"expr":"COUNTBLANK({$source.items.owner:Company.name})","op":"eq","value":"1"}`)})
		if err != nil || len(page.Items) != 3 {
			t.Errorf("wrong COUNTBLANK on source %+v: %+v %v", source, page, err)
		}
	}
}

func TestCandidateRuleTraversesIdentityWithoutDisplayName(t *testing.T) {
	for _, tc := range []struct {
		kind, targets, path string
	}{
		{"relation", `["Company"]`, "customer.limit"},
		{"parent", `["Company","Purchase"]`, "customer:Company.limit"},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			ctx := t.Context()
			repo, _, admin := aclRecordFixture(t, fstest.MapFS{
				"definition/objects/Company.json":  {Data: []byte(`{"fields":{"limit":{"type":"integer"}}}`)},
				"definition/objects/Offer.json":    {Data: []byte(`{"fields":{"customer":{"type":"` + tc.kind + `"}},"relations":{"customer":{"targets":` + tc.targets + `}}}`)},
				"definition/objects/Purchase.json": {Data: []byte(`{"fields":{"offer":{"type":"relation","settings":{"filters":{"Offer":[{"field":"` + tc.path + `","op":"gt","value":0}]}}}},"relations":{"offer":{"targets":["Offer"]}}}`)},
			})
			actor, role := costActor(t, repo, admin)
			company := fCreate(t, repo, admin, "Company", map[string]any{"name": "Private label", "limit": 2})
			values := map[string]any{"name": "Candidate", "customerId": company.ID}
			if tc.kind == "parent" {
				values["customerParentType"] = "Company"
			}
			offer := fCreate(t, repo, admin, "Offer", values)
			purchase := fCreate(t, repo, admin, "Purchase", map[string]any{"name": "Order"})
			grant := func(object string, hidden ...string) {
				t.Helper()
				read := records.RoleGrant{RoleID: role, Action: "read", Scope: "all", AttributeAccess: map[string]metadata.AccessLevel{}}
				for _, key := range hidden {
					read.AttributeAccess[key] = metadata.AccessNone
				}
				policy := records.ObjectACL{Grants: []records.RoleGrant{read}}
				if object == "Purchase" {
					for _, action := range []string{"update", "relate"} {
						policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role, Action: action, Scope: "all"})
					}
				}
				if err := repo.publishACL(ctx, admin, object, policy); err != nil {
					t.Fatal(err)
				}
			}
			grant("Purchase")
			grant("Company")
			grant("Offer", "customerName")
			q := records.Query{CandidateField: "offer", Source: &records.QuerySource{Object: "Purchase", ID: purchase.ID}, Fields: []string{"customer"}}
			page, err := repo.Query(ctx, actor, "Offer", q)
			if err != nil || len(page.Items) != 1 || page.Items[0].ID != offer.ID || page.Items[0].Values["customerId"] != company.ID {
				t.Fatal(page, err)
			}
			if _, exposed := page.Items[0].Values["customerName"]; exposed {
				t.Fatal("returned hidden relation label")
			}
			// A readable relation field can still point at an active row that
			// the current reader cannot see. Neither polarity may match it.
			if err := repo.publishACL(ctx, admin, "Company", records.ObjectACL{Grants: []records.RoleGrant{
				{RoleID: role, Action: "read", Scope: "own"},
			}}); err != nil {
				t.Fatal(err)
			}
			key := strings.TrimSuffix(tc.path, ".limit")
			for _, text := range []string{key + " isNull", "not " + key + " isNull", "not " + key + ` has "` + company.ID + `"`} {
				result, err := repo.Query(ctx, actor, "Offer", records.Query{FilterText: text})
				if err != nil || len(result.Items) != 0 {
					t.Errorf("hidden target matched %s: %v %v", text, result.Items, err)
				}
			}
			grant("Company")
			save := func() (records.Row, error) {
				return repo.Update(ctx, actor, "Purchase", purchase.ID, records.Change{Version: purchase.Version, Values: map[string]any{"offerId": offer.ID}})
			}
			// A choice made earlier must still satisfy today's grants.
			denied := func(key string) {
				t.Helper()
				if _, err := save(); !errors.Is(err, records.ErrForbidden) {
					t.Fatalf("saved with hidden %s: %v", key, err)
				}
			}
			grant("Offer", "customerId")
			denied("customerId")
			if tc.kind == "parent" {
				grant("Offer", "customerParentType")
				denied("customerParentType")
			}
			grant("Offer", "customerName")
			grant("Company", "limit")
			denied("limit")
			grant("Company")
			saved, err := save()
			if err != nil || saved.Values["offerId"] != offer.ID {
				t.Fatalf("candidate could not be saved with only its intermediate label hidden: %+v %v", saved, err)
			}
		})
	}
}

func TestCandidateRuleArchivedTarget(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Batch.json":    {Data: []byte(`{"fields":{"offer":{"type":"relation","settings":{"filters":{"Offer":[{"field":"customer.name","op":"isNull"},{"field":"customer","op":"isNull"}]}}}},"relations":{"offer":{"targets":["Offer"]}}}`)},
		"definition/objects/Offer.json":    {Data: []byte(`{"fields":{"customer":{"type":"relation"}},"relations":{"customer":{"targets":["Customer"]}}}`)},
		"definition/objects/Customer.json": {Data: []byte(`{}`)},
	})
	customer := fCreate(t, repo, p, "Customer", map[string]any{"name": "C"})
	offer := fCreate(t, repo, p, "Offer", map[string]any{"name": "offer", "customerId": customer.ID})
	blank := fCreate(t, repo, p, "Offer", map[string]any{"name": "empty"})
	check := func(archived bool) {
		t.Helper()
		id := records.NewID()
		draft := &records.DraftView{ID: id, Revision: 1, Values: map[string]any{"name": "batch"}}
		page, err := repo.Query(ctx, p, "Offer", records.Query{CandidateField: "offer", Source: &records.QuerySource{Object: "Batch", ID: id, DraftRevision: 1, Draft: draft}})
		if err != nil {
			t.Fatal(err)
		}
		matches := map[string]bool{}
		for _, item := range page.Items {
			matches[item.ID] = true
		}
		if !matches[blank.ID] || matches[offer.ID] != archived {
			t.Errorf("picker with archived=%t: %+v", archived, page.Items)
		}
		node := records.Node{Object: "Batch", ID: id, Values: map[string]any{"name": "batch", "offerId": offer.ID}}
		issues, err := repo.PreviewDraft(ctx, p, node, nil, map[records.Ref]map[string]any{{Object: node.Object, ID: node.ID}: node.Values})
		if err != nil || archived && len(issues) > 0 || !archived && (len(issues) != 1 || issues[0].Code != "relation_filtered") {
			t.Errorf("preview: %v %v", issues, err)
		}
		_, err = repo.Create(ctx, p, node.Object, records.Change{ID: id, Values: node.Values})
		if !archived {
			expectDynamicIssue(t, err, "offer", "relation_filtered")
		} else if err != nil {
			t.Fatal(err)
		}
	}
	check(false)
	if err := repo.Archive(ctx, p, "Customer", customer.ID, customer.Version); err != nil {
		t.Fatal(err)
	}
	check(true)
	if _, err := repo.Restore(ctx, p, "Customer", customer.ID, customer.Version+1); err != nil {
		t.Fatal(err)
	}
	check(false)
}

func TestCandidateContextUniquePair(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Allocation.json": {Data: []byte(`{"settings":{"indexes":{"groups":[{"id":21,"fields":["payment","item"],"unique":true}]}},"fields":{"payment":{"type":"relation"},"item":{"type":"relation"}},"relations":{"payment":{"targets":["Payment"]},"item":{"targets":["Item"]}}}`)},
		"definition/objects/Payment.json":    {Data: []byte(`{"fields":{"lines":{"type":"relation_many"}},"relations":{"lines":{"targets":["Allocation"],"inverseOf":"payment"}}}`)},
		"definition/objects/Item.json":       {Data: []byte(`{"fields":{}}`)},
	})
	ctx := t.Context()
	create := func(name string) string {
		r, err := repo.Create(ctx, p, "Item", records.Change{Values: map[string]any{"name": name}})
		if err != nil {
			t.Fatal(err)
		}
		return r.ID
	}
	a, b := create("A"), create("B")
	parent := records.NewID()
	draft := &records.DraftView{ID: records.NewID(), Revision: 1, Values: map[string]any{"name": "mine", "paymentId": parent, "itemId": b}, Related: []records.Node{
		{Object: "Payment", ID: parent, Values: map[string]any{"name": "payment"}},
		{Object: "Allocation", ID: records.NewID(), Values: map[string]any{"name": "other", "paymentId": parent, "itemId": a}},
	}}
	q := records.Query{CandidateField: "item", Source: &records.QuerySource{Object: "Allocation", ID: draft.ID, DraftRevision: 1, Draft: draft}, IncludeTotal: true, Limit: 1}
	page, err := repo.Query(ctx, p, "Item", q)
	if err != nil || page.Total == nil || *page.Total != 1 || len(page.Items) != 1 || page.Items[0].ID != b {
		t.Fatalf("expected only own selection: %+v %v", page, err)
	}
}

func TestCandidateContextAllLinks(t *testing.T) {
	files := fstest.MapFS{
		"definition/objects/Allocation.json": {Data: []byte(`{"fields":{"payment":{"type":"relation"},"item":{"type":"relation","settings":{"filters":{"Item":[{"op":"matchesAllLinks","field":"order","value":{"source":"payment.order"}}]}}}},"relations":{"payment":{"targets":["Payment"]},"item":{"targets":["Item"]}}}`)},
		"definition/objects/Payment.json":    {Data: []byte(`{"fields":{"order":{"type":"relation","settings":{"filters":{"Purchase":[{"op":"matchesAllLinks","field":"$self","value":{"source":"lines.item.order"}}]}}},"lines":{"type":"relation_many"}},"relations":{"lines":{"targets":["Allocation"],"inverseOf":"payment"},"order":{"targets":["Purchase"]}}}`)},
		"definition/objects/Item.json":       {Data: []byte(`{"fields":{"order":{"type":"relation"}},"relations":{"order":{"targets":["Purchase"]}}}`)},
		"definition/objects/Purchase.json":   {Data: []byte(`{"fields":{}}`)},
	}
	// lines.item.order reaches the purchase ID on the third hop.
	hops := 3
	catalog, err := (metadata.Compiler{MaxHops: &hops}).LoadPublicationMessages(resources.Factory(), files, nil, nil, nil, nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	repo, pool, p := recordFixtureWithCatalog(t, catalog)
	ctx := t.Context()
	if limit, err := (&Service{sessionPool: pool}).ExpressionMaxHops(ctx, 2); err != nil || limit != hops {
		t.Fatalf("saved candidate filter: want %d hops after restart, got %d: %v", hops, limit, err)
	}
	create := func(object string, v map[string]any) records.Row {
		r, err := repo.Create(ctx, p, object, records.Change{Values: v})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	a, b := create("Purchase", map[string]any{"name": "A"}), create("Purchase", map[string]any{"name": "B"})
	x, y := create("Item", map[string]any{"name": "X", "orderId": a.ID}), create("Item", map[string]any{"name": "Y", "orderId": b.ID})
	parent := records.NewID()
	line := func(item string) records.Node {
		return records.Node{Object: "Allocation", ID: records.NewID(), Values: map[string]any{"name": "other", "paymentId": parent, "itemId": item}}
	}
	draft := &records.DraftView{ID: parent, Revision: 1, Values: map[string]any{"name": "payment"}, Related: []records.Node{line(x.ID)}}
	check := func(object, field, target, id string) {
		t.Helper()
		q := records.Query{CandidateField: field, Source: &records.QuerySource{Object: object, ID: draft.ID, DraftRevision: 1, Draft: draft}, IncludeTotal: true}
		page, err := repo.Query(ctx, p, target, q)
		if err != nil || id == "" && len(page.Items) != 0 || id != "" && (len(page.Items) != 1 || page.Items[0].ID != id) {
			t.Fatalf("wanted %s: %+v %v", id, page, err)
		}
	}
	check("Payment", "order", "Purchase", a.ID)
	// A context edit can invalidate both directions. Keep the draft editable
	// and report each retained selection until the owner corrects the order.
	root := records.Node{Object: "Payment", ID: parent, Values: map[string]any{"name": "payment", "orderId": b.ID}}
	selected := map[records.Ref]map[string]any{{Object: "Payment", ID: parent}: {"orderId": b.ID}}
	if issues, err := repo.PreviewDraft(ctx, p, root, draft.Related, selected); err != nil || len(issues) != 0 {
		t.Fatalf("context edit rejected: %+v %v", issues, err)
	}
	projection, err := repo.ProjectDraft(ctx, p, root, draft.Related, selected)
	if err != nil || len(projection.Issues) != 2 {
		t.Fatalf("wanted both invalid selections: %+v %v", projection.Issues, err)
	}
	want := map[string]string{parent: "order", draft.Related[0].ID: "item"}
	for _, issue := range projection.Issues {
		if issue.Code != "relation_filtered" || want[issue.ID] != issue.Field {
			t.Fatal(issue)
		}
		delete(want, issue.ID)
	}
	root.Values["orderId"] = a.ID
	projection, err = repo.ProjectDraft(ctx, p, root, draft.Related, nil)
	if err != nil || len(projection.Issues) != 0 {
		t.Fatalf("correction: %+v %v", projection.Issues, err)
	}
	draft.Related = append(draft.Related, line(y.ID))
	check("Payment", "order", "Purchase", "")
	// A selected item with no purchase cannot belong to any purchase,
	// even when another selected item has one.
	unassigned := create("Item", map[string]any{"name": "Unassigned"})
	draft.Related = []records.Node{line(unassigned.ID)}
	check("Payment", "order", "Purchase", "")
	draft.Related = append(draft.Related, line(x.ID))
	check("Payment", "order", "Purchase", "")
	projection, err = repo.ProjectDraft(ctx, p, root, draft.Related, nil)
	if err != nil || len(projection.Issues) != 2 {
		t.Fatalf("missing order must invalidate both selections: %+v %v", projection.Issues, err)
	}
	// An incomplete allocation without an item is not a selection.
	delete(draft.Related[0].Values, "itemId")
	check("Payment", "order", "Purchase", a.ID)
	draft = &records.DraftView{ID: records.NewID(), Revision: 1, Values: map[string]any{"name": "mine", "paymentId": parent}, Related: []records.Node{{Object: "Payment", ID: parent, Values: map[string]any{"name": "payment", "orderId": b.ID}}}}
	check("Allocation", "item", "Item", y.ID)
	payment := create("Payment", map[string]any{"name": "saved", "orderId": a.ID})
	_, err = repo.Create(ctx, p, "Allocation", records.Change{Values: map[string]any{"name": "invalid", "paymentId": payment.ID, "itemId": y.ID}})
	expectDynamicIssue(t, err, "item", "relation_filtered")
	create("Allocation", map[string]any{"name": "valid", "paymentId": payment.ID, "itemId": x.ID})
	saved, err := repo.Get(ctx, p, "Payment", payment.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = repo.Update(ctx, p, "Payment", payment.ID, records.Change{Version: saved.Version, Values: map[string]any{"orderId": b.ID}})
	expectDynamicIssue(t, err, "order", "relation_filtered")
	item, err := repo.Get(ctx, p, "Item", x.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = repo.Update(ctx, p, "Item", x.ID, records.Change{Version: item.Version, Values: map[string]any{"orderId": b.ID}})
	expectDynamicIssue(t, err, "item", "relation_filtered")

}
