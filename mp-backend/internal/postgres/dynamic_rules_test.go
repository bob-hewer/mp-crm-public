package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func expectDynamicIssue(t *testing.T, err error, field, code string) {
	t.Helper()
	for _, issue := range records.ValidationIssues(err) {
		if issue.Field == field && issue.Code == code {
			return
		}
	}
	t.Fatalf("want %s.%s, got %v (%v)", field, code, err, records.ValidationIssues(err))
}

func TestDynamicRulesFinalGraph(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{"fields":{
 "closed":{"type":"boolean"},
 "note":{"type":"short_text","settings":{"rules":{"required":[{"field":"closed","op":"eq","value":true}],"visible":[{"field":"closed","op":"eq","value":true}]}}},
 "fixed":{"type":"short_text","settings":{"rules":{"editable":[{"field":"closed","op":"eq","value":true}]}}},
 "qty":{"type":"integer","settings":{"rules":{"validation":{"invalidWhen":[{"field":"qty","op":"gt","value":{"field":"limit"}}],"message":"Quantity exceeds limit"}}}},
 "limit":{"type":"integer"},
 "stage":{"type":"enum","settings":{"options":["a","b"],"optionRules":[{"conditions":[{"field":"closed","op":"eq","value":true}],"optionKeys":["b"]},{"conditions":[],"optionKeys":["a"]}]}}
 }}`)}})
	row, err := repo.Create(ctx, p, "Deal", records.Change{Values: map[string]any{"name": "Deal", "stage": "a", "qty": 3, "limit": 4}})
	if err != nil {
		t.Fatal(err)
	}
	update := func(values map[string]any) error {
		var err error
		var next records.Row
		next, err = repo.Update(ctx, p, "Deal", row.ID, records.Change{Version: row.Version, Values: values})
		if err == nil {
			row = next
		}
		return err
	}
	err = update(map[string]any{"closed": true})
	expectDynamicIssue(t, err, "note", "required")
	if issue := records.ValidationIssues(err)[0]; len(issue.CausedBy) != 1 || issue.CausedBy[0].Field != "closed" {
		t.Fatal(issue)
	}
	if err := update(map[string]any{"name": "renamed"}); err != nil || len(row.Warnings) != 0 {
		t.Fatal(row, err)
	}
	err = update(map[string]any{"limit": 2})
	expectDynamicIssue(t, err, "qty", "invalid_when")
	if issues := records.ValidationIssues(err); len(issues) != 1 || len(issues[0].CausedBy) != 1 || issues[0].CausedBy[0].Field != "limit" {
		t.Fatal(issues)
	}
	expectDynamicIssue(t, update(map[string]any{"stage": "b"}), "stage", "option_unavailable")
	if err := update(map[string]any{"closed": true, "note": "ok"}); err != nil {
		t.Fatal(err)
	}
	expectDynamicIssue(t, update(map[string]any{"fixed": "changed"}), "fixed", "not_editable")
	if err := update(map[string]any{"stage": "b"}); err != nil {
		t.Fatal(err)
	}
}

func TestDynamicRelatedRules(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{"fields":{
 "closed":{"type":"boolean"},"limit":{"type":"integer"},
 "items":{"type":"relation_many","settings":{
 "filters":{"Entry":[{"field":"valid","op":"eq","value":true}]},
 "rules":{"validation":{"invalidWhen":[{"field":"qty","op":"gt","value":{"source":"limit"}}],"relatedObject":"Entry","message":"Too many","onEnter":[{"field":"closed","op":"eq","value":true}]}}}}
 },"relations":{"items":{"targets":["Entry"],"inverseOf":"order"}}}`)},
		"definition/objects/Entry.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"},"valid":{"type":"boolean"},"order":{"type":"relation"}},"relations":{"order":{"targets":["Order"]}}}`)},
	})
	order, err := repo.Create(ctx, p, "Order", records.Change{Values: map[string]any{"name": "Test", "limit": 3}})
	if err != nil {
		t.Fatal(err)
	}
	add := func(valid bool) error {
		_, err := repo.Create(ctx, p, "Entry", records.Change{Values: map[string]any{"name": "A", "orderId": order.ID, "qty": 4, "valid": valid}})
		return err
	}
	expectDynamicIssue(t, add(false), "items", "relation_filtered")
	if err = add(true); err != nil {
		t.Fatal(err)
	}
	update := func(values map[string]any) error {
		row, err := repo.Get(ctx, p, "Order", order.ID)
		if err != nil {
			t.Fatal(err)
		}
		_, err = repo.Update(ctx, p, "Order", order.ID, records.Change{Version: row.Version, Values: values})
		return err
	}
	expectDynamicIssue(t, update(map[string]any{"closed": true}), "items", "invalid_when")
	if err := update(map[string]any{"closed": true, "limit": 5}); err != nil {
		t.Fatal(err)
	}
	if err := update(map[string]any{"limit": 2}); err != nil {
		t.Fatal(err)
	}
	row, err := repo.Get(ctx, p, "Order", order.ID)
	if err != nil || len(row.Warnings) != 1 || row.Warnings[0].Field != "items" || row.Warnings[0].Code != "invalid_when" || row.Warnings[0].Severity != "warning" {
		t.Fatal(row, err)
	}
	expectDynamicIssue(t, update(map[string]any{"closed": true}), "items", "invalid_when")
	// The page loader stores an oversized membership without loading its
	// targets. Detail warnings must not turn it into a failed read.
	err = repo.run(ctx, p, func(tx *recordTx) error {
		ref := records.Ref{Object: "Order", ID: order.ID}
		in := tx.ruleInputs(nil)
		if e := in.load([]records.Ref{ref}); e != nil {
			return e
		}
		in.page = true
		in.members[endpoint{ref, "items"}] = make([]records.Ref, maxRuleLinks+1)
		warnings, e := in.validationWarnings(ref)
		if e != nil || len(warnings) != 0 {
			t.Errorf("unknown membership: %v %v", warnings, e)
		}
		if _, e = in.links(ref, "items"); !errors.Is(e, records.ErrInvalid) {
			t.Errorf("expected a strict check on write: %v", e)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestDynamicDraftStates(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
 "qty":{"type":"integer"},"score":{"type":"expression","settings":{"expressionTemplate":{"source":"{qty} * 2"}}},
 "note":{"type":"short_text","settings":{"rules":{"required":[{"field":"score","op":"gt","value":"3"}],"visible":[{"field":"qty","op":"eq","value":0}]}}},
 "code":{"type":"short_text","settings":{"rules":{"editable":[{"field":"qty","op":"eq","value":2}]}}},
 "stage":{"type":"enum","settings":{"options":["a","b"],"optionRules":[{"conditions":[{"field":"qty","op":"gt","value":1}],"optionKeys":["b"]}]}}
 }}`)}})
	id := records.NewID()
	candidate := records.Node{Object: "Proposal", ID: id, Values: map[string]any{"name": "Sample", "qty": 2}}
	states, err := repo.DraftRuleStates(ctx, p, candidate, nil)
	if err != nil {
		t.Fatal(err)
	}
	check := func(states map[string]records.RuleState) {
		t.Helper()
		n, c, s := states["note"], states["code"], states["stage"]
		if n.Required == nil || !*n.Required || n.Visible == nil || !*n.Visible || c.Editable == nil || *c.Editable || s.OptionKeys == nil || len(*s.OptionKeys) != 1 || (*s.OptionKeys)[0] != "b" {
			t.Fatalf("states %+v", states)
		}
	}
	check(states)
	issues, err := repo.PreviewDraft(ctx, p, candidate, nil, map[records.Ref]map[string]any{{Object: "Proposal", ID: id}: {"qty": 2}})
	if err != nil || len(issues) != 0 {
		t.Fatal("blur should allow an unfinished creation form", issues, err)
	}
	_, err = repo.Create(ctx, p, "Proposal", records.Change{ID: id, Values: candidate.Values})
	expectDynamicIssue(t, err, "note", "required")
	candidate.Values["note"] = nil
	issues, err = repo.PreviewDraft(ctx, p, candidate, nil, map[records.Ref]map[string]any{{Object: "Proposal", ID: id}: {"note": nil}})
	if err != nil || len(issues) != 1 || issues[0].Field != "note" || issues[0].Code != "required" {
		t.Fatal(issues, err)
	}
	candidate.Values["note"] = "OK"
	if _, err := repo.Create(ctx, p, "Proposal", records.Change{ID: id, Values: candidate.Values}); err != nil {
		t.Fatal(err)
	}
	row, err := repo.Get(ctx, p, "Proposal", id)
	if err != nil {
		t.Fatal(err)
	}
	check(row.RuleStates)
}

func TestDynamicRuleSnapshotsAndDraftLinks(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/catalogs/f47ac10b-58cc-4372-a567-0e02b2c3d479.json": {Data: []byte(`{"name":"Code","options":["a","b"]}`)},
		"definition/objects/Quote.json": {Data: []byte(`{"fields":{
 "active":{"type":"boolean"},
 "note":{"type":"short_text","settings":{"required":true,"rules":{"required":[{"field":"active","op":"eq","value":false}]}}},
 "code":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"f47ac10b-58cc-4372-a567-0e02b2c3d479"},"optionRules":[{"input":"persisted","conditions":[{"field":"active","op":"eq","value":true}],"optionKeys":["b"]}]}},
 "account":{"type":"relation","settings":{"filters":{"Account":[{"field":"active","op":"eq","value":true}]},"rules":{"required":[{"field":"active","op":"eq","value":true}]}}}
 },"relations":{"account":{"targets":["Account"]}}}`)},
		"definition/objects/Account.json": {Data: []byte(`{"fields":{"active":{"type":"boolean"}}}`)},
	})
	id, aid := records.NewID(), records.NewID()
	related := []records.Node{{Object: "Account", ID: aid, Values: map[string]any{"name": "Target", "active": false}}}
	node := records.Node{Object: "Quote", ID: id, Values: map[string]any{"name": "a", "active": false, "accountId": aid, "code": "a"}}
	problems, err := repo.PreviewDraft(ctx, p, node, related, map[records.Ref]map[string]any{{Object: "Quote", ID: id}: {"accountId": aid}})
	if err != nil || len(problems) != 1 || problems[0].Code != "relation_filtered" {
		t.Fatal(problems, err)
	}
	related[0].Values["active"] = true
	row, err := repo.Create(ctx, p, node.Object, records.Change{ID: id, Values: node.Values, Related: related})
	if err != nil {
		t.Fatal(err)
	}
	row, err = repo.Update(ctx, p, node.Object, id, records.Change{Version: row.Version, Values: map[string]any{"active": true, "note": "new", "code": "a"}})
	if err != nil {
		t.Fatal(err)
	}
	target, err := repo.Get(ctx, p, "Account", aid)
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.Delete(ctx, p, "Account", aid, target.Version); err == nil || len(records.ValidationIssues(err)) > 0 {
		t.Fatal("exposed incident or deleted mandatory relation", err)
	}
	row, err = repo.Update(ctx, p, node.Object, id, records.Change{Version: row.Version, Values: map[string]any{"code": "b"}})
	if err != nil {
		t.Fatal(err)
	}
	pr, err := repo.ProjectDraft(ctx, p, records.Node{Object: node.Object, ID: id, Version: row.Version, Values: map[string]any{"active": false}}, nil, nil)
	if err != nil || pr.RuleStates["code"].OptionKeys == nil || len(*pr.RuleStates["code"].OptionKeys) != 1 || (*pr.RuleStates["code"].OptionKeys)[0] != "b" {
		t.Fatal(pr, err)
	}
	_, err = repo.Update(ctx, p, node.Object, id, records.Change{Version: row.Version, Values: map[string]any{"active": false, "code": "a"}})
	expectDynamicIssue(t, err, "code", "option_unavailable")
}

func TestDynamicRuleScopesAndMessages(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
 "hiddenInput":{"type":"boolean"},
 "entries":{"type":"relation_many","settings":{"rules":{"validation":{"relatedObject":"Entry","onEnter":[{"field":"hiddenInput","op":"eq","value":true}],"invalidWhen":[{"field":"qty","op":"gt","value":0}],"message":"Private related check"}}}},
 "publicInput":{"type":"short_text","settings":{"rules":{"validation":{"invalidWhen":[{"op":"or","args":[{"field":"hiddenInput","op":"eq","value":false},{"field":"publicInput","op":"eq","value":"bad"}]}],"message":"Secret check"}}}},
 "audit":{"type":"short_text","settings":{"rules":{"validation":{"invalidWhen":[{"field":"hiddenInput","op":"eq","value":true},{"field":"audit","op":"eq","value":"invalid"}],"message":"Private"}}}},
 "ownInput":{"type":"integer"},
 "qty":{"type":"integer"},
 "calc":{"type":"expression","settings":{"expressionTemplate":{"source":"{qty} * 2"}}},
 "always":{"type":"short_text","settings":{"rules":{"visible":[{"field":"qty","op":"eq","value":2}],"required":[{"field":"ownInput","op":"eq","value":2}],"editable":[{"field":"calc","op":"eq","value":"2"}]}}},
 "allowed":{"type":"enum","settings":{"options":["a","b"],"optionRules":[{"conditions":[{"field":"qty","op":"lt","value":5}],"optionKeys":["b"]}]}},
 "restricted":{"type":"enum","settings":{"options":["a","b"],"optionRules":[{"conditions":[{"field":"ownInput","op":"lt","value":5}],"optionKeys":["b"]},{"conditions":[],"optionKeys":["a"]}]}},
 "note":{"type":"short_text","settings":{"rules":{"visible":[{"field":"hiddenInput","op":"eq","value":true}],"validation":{"invalidWhen":[{"op":"or","args":[{"field":"note","op":"eq","value":"forbidden"},{"field":"note","op":"eq","value":{"field":"name"}}]}],"message":"Choose another text"}}}},
 "protected":{"type":"short_text","settings":{"rules":{"editable":[{"field":"hiddenInput","op":"eq","value":true}]}}}
 },"relations":{"entries":{"targets":["Entry"]}}}`)},
		"definition/objects/Entry.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"}}}`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{"key": "seller", "name": "Seller", "users": []any{map[string]any{"id": actor.SubjectID}}}})
	if err != nil {
		t.Fatal(err)
	}
	grant := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"hiddenInput": metadata.AccessNone, "ownInput": metadata.AccessOwn}}
	if err := repo.publishACL(ctx, admin, "Proposal", records.ObjectACL{Grants: []records.RoleGrant{grant, {RoleID: role.ID, Action: "update", Scope: "all"}}}); err != nil {
		t.Fatal(err)
	}
	view, err := repo.RecordSchema(ctx, actor, "Proposal")
	if err != nil {
		t.Fatal(err)
	}
	if rules := view.Fields["always"].Rules; len(rules) != 1 || len(rules["visible"]) != 1 {
		t.Fatalf("local rules %+v", rules)
	}
	if len(view.Fields["allowed"].OptionRules) != 1 || len(view.Fields["restricted"].OptionRules) != 0 {
		t.Fatalf("incomplete or inaccessible option rules %+v / %+v", view.Fields["allowed"].OptionRules, view.Fields["restricted"].OptionRules)
	}
	for _, key := range []string{"protected", "note"} {
		if rules := view.Fields[key].Rules; len(rules) != 0 {
			t.Fatalf("private rule on %s: %+v", key, rules)
		}
	}
	adminView, err := repo.RecordSchema(ctx, admin, "Proposal")
	if err != nil || len(adminView.Fields["note"].Rules) != 1 || len(adminView.Fields["note"].Rules["visible"]) != 1 {
		t.Fatalf("validation must stay private %+v %v", adminView.Fields["note"].Rules, err)
	}
	row, err := repo.Create(ctx, admin, "Proposal", records.Change{Values: map[string]any{"name": "Sample", "hiddenInput": true}})
	if err != nil {
		t.Fatal(err)
	}
	visible, err := repo.Get(ctx, actor, "Proposal", row.ID)
	if _, leaked := visible.RuleStates["note"]; err != nil || leaked {
		t.Fatal(visible, err)
	}
	if _, leaked := visible.RuleStates["protected"]; leaked {
		t.Fatal(visible, err)
	}
	row, err = repo.Update(ctx, actor, "Proposal", row.ID, records.Change{Version: row.Version, Values: map[string]any{"qty": 3}})
	if err != nil || len(row.Warnings) != 0 {
		t.Fatal("unrelated edits must not require private inputs", row, err)
	}
	_, err = repo.Update(ctx, actor, "Proposal", row.ID, records.Change{Version: row.Version, Values: map[string]any{"protected": "try"}})
	if !errors.Is(err, records.ErrForbidden) || len(records.ValidationIssues(err)) > 0 {
		t.Fatalf("private rule disclosed details: %v", err)
	}
	_, err = repo.Update(ctx, actor, "Proposal", row.ID, records.Change{Version: row.Version, Values: map[string]any{"publicInput": "bad"}})
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "invalid_value" || issues[0].DiagnosticCode != "invalid_when" || issues[0].Field != "publicInput" || len(issues[0].Params) != 0 || len(issues[0].CausedBy) != 0 {
		t.Fatalf("expected a safe generic error: %+v %v", issues, err)
	}
	_, err = repo.Update(ctx, actor, "Proposal", row.ID, records.Change{Version: row.Version, Values: map[string]any{"publicInput": "undecided"}})
	var denied *records.RuleAccessError
	if !errors.Is(err, records.ErrForbidden) || !errors.As(err, &denied) || denied.Field != "publicInput" {
		t.Fatalf("unknown result must not authorize the edit: %v", err)
	}
	_, err = repo.Update(ctx, admin, "Proposal", row.ID, records.Change{Version: row.Version, Values: map[string]any{"note": "forbidden"}})
	issues := records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].Params["message"] != "Choose another text" {
		t.Fatalf("missing message: %+v %v", issues, err)
	}
}

func TestRelationCreationCondition(t *testing.T) {
	c := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{"fields":{"closed":{"type":"boolean"},"items":{"type":"relation_many","settings":{"toggleCreateWhen":[{"field":"closed","op":"eq","value":true}]}},"review":{"type":"relation","settings":{"allowCreateRelation":false,"toggleCreateWhen":[{"field":"closed","op":"eq","value":true}]}},"bill":{"type":"relation"},"approval":{"type":"relation","settings":{"toggleCreateWhen":[{"field":"review.name","op":"eq","value":"OK"}]}}},"relations":{"items":{"targets":["Item"],"inverseOf":"order"},"review":{"targets":["Item"]},"bill":{"targets":["Bill"]},"approval":{"targets":["Item"]}}}`)},
		"definition/objects/Item.json":  {Data: []byte(`{"fields":{"order":{"type":"relation"}},"relations":{"order":{"targets":["Order"]}}}`)},
		"definition/objects/Bill.json":  {Data: []byte(`{"settings":{"allowCreateRelation":false},"fields":{}}`)},
	})
	type v = map[string]any
	view, err := r.RecordSchema(c, p, "Order")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"items", "review"} {
		field := view.Fields[name]
		if !field.ConditionalCreation || len(field.Rules["allowCreateRelation"]) != 1 || len(field.CreateTargets) != 1 {
			t.Fatalf("missing local creation rule or target for %s: %+v", name, field)
		}
	}
	if len(view.Fields["bill"].CreateTargets) != 0 || len(view.Fields["approval"].Rules) != 0 || !view.Fields["approval"].ConditionalCreation {
		t.Fatal("target prohibition or remote condition disclosed")
	}
	if !view.Fields["review"].PreviewRules || view.Fields["closed"].PreviewRules || view.Fields["name"].PreviewRules {
		t.Fatal("only a change to the source relation needs server evaluation")
	}
	order := fCreate(t, r, p, "Order", v{"name": "order", "closed": false})
	for _, closed := range []bool{false, true, false} {
		states, err := r.DraftRuleStates(c, p, records.Node{Object: "Order", ID: records.NewID(), Values: v{"name": "draft", "closed": closed}}, nil)
		if err != nil {
			t.Fatal(err)
		}
		for key, want := range map[string]bool{"items": !closed, "review": closed} {
			if got := states[key].AllowCreateRelation; got == nil || *got != want {
				t.Fatal(key, states)
			}
		}
	}
	write := func(field, target string, closed bool, want bool) {
		t.Helper()
		id := records.NewID()
		values := v{"closed": closed}
		if field == "items" {
			values[field] = []any{v{"id": id}}
		} else {
			values[field+"Id"] = id
		}
		row, err := r.Update(c, p, "Order", order.ID, records.Change{Version: order.Version, Values: values, Related: []records.Node{{Object: target, ID: id, Values: v{"name": "new"}}}})
		if want {
			if err != nil {
				t.Fatal(field, err)
			}
			order = row
		} else if !errors.Is(err, records.ErrForbidden) {
			t.Fatal(field, err)
		}
	}
	write("items", "Item", true, false)
	write("items", "Item", false, true)
	write("review", "Item", false, false)
	write("review", "Item", true, true)
	write("bill", "Bill", false, false)
	bill := fCreate(t, r, p, "Bill", v{"name": "independent"})
	if _, err := r.Update(c, p, "Order", order.ID, records.Change{Version: order.Version, Values: v{"billId": bill.ID}}); err != nil {
		t.Fatal(err)
	}
}

func TestRelatedCreationBetweenPeers(t *testing.T) {
	ctx := t.Context()
	repo, _, actor := recordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{
			"fields":{"items":{"type":"relation_many"}},
			"relations":{"items":{"targets":["Item"]}}
		}`)},
		"definition/objects/Item.json": {Data: []byte(`{
			"fields":{"peer":{"type":"relation","settings":{"allowCreateRelation":false}}},
			"relations":{"peer":{"targets":["Item"]}}
		}`)},
	})
	type values = map[string]any
	first, second := records.NewID(), records.NewID()
	cmd := records.Change{
		Values: values{"name": "order", "items": []any{values{"id": first}}},
		Related: []records.Node{
			{Object: "Item", ID: first, Values: values{"name": "first", "peerId": second}},
			{Object: "Item", ID: second, Values: values{"name": "second"}},
		},
	}
	if _, err := repo.Create(ctx, actor, "Order", cmd); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("creation through a restricted peer field: %v", err)
	}
	cmd.Values["items"] = []any{values{"id": first}, values{"id": second}}
	if _, err := repo.Create(ctx, actor, "Order", cmd); err != nil {
		t.Fatal(err)
	}
	row, err := repo.Get(ctx, actor, "Item", first)
	if err != nil || row.Values["peerId"] != second {
		t.Fatalf("independently created items lost their link: %v %v", row.Values, err)
	}
}

func TestDynamicEditabilityInvertsBaseWithinChannel(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
 "conditional":{"type":"short_text","settings":{"visible":false,"rules":{"visible":[{"field":"name","op":"contains","value":"QA"}]}}},
 "hidden":{"type":"short_text","settings":{"hidden":true,"visible":false,"rules":{"visible":[{"field":"name","op":"contains","value":"QA"}]}}},
 "manual":{"type":"short_text","settings":{"editability":"editable","rules":{"editable":[{"field":"name","op":"contains","value":"QA"}]}}},
 "locked":{"type":"short_text","settings":{"editability":"read_only","rules":{"editable":[{"field":"name","op":"contains","value":"QA"}]}}},
 "initial":{"type":"short_text","settings":{"editability":"read_only_after_create","rules":{"editable":[{"field":"name","op":"contains","value":"QA"}]}}},
 "external":{"type":"short_text","settings":{"editability":"api_only","rules":{"editable":[{"field":"name","op":"contains","value":"QA"}]}}}
 }}`)}})
	for _, name := range []string{"Sample", "QA", "QA · Test", "Sample again"} {
		node := records.Node{Object: "Proposal", ID: records.NewID(), Values: map[string]any{"name": name}}
		check := func(states map[string]records.RuleState, create bool) {
			t.Helper()
			enabled := name == "Sample" || name == "Sample again"
			if visible := states["conditional"].Visible; visible == nil || *visible == enabled {
				t.Fatalf("%s visibility: %v", name, visible)
			}
			if visible := states["hidden"].Visible; visible != nil && *visible {
				t.Fatal("condition disclosed a globally hidden field")
			}
			for key, want := range map[string]bool{"manual": enabled, "initial": enabled && create, "locked": !enabled, "external": false} {
				if got := states[key].Editable; got == nil || *got != want {
					t.Fatalf("%s create=%t %s: got %v, want %t", name, create, key, got, want)
				}
			}
		}
		states, err := repo.DraftRuleStates(ctx, p, node, nil)
		if err != nil {
			t.Fatal(err)
		}
		check(states, true)
		row, err := repo.Create(ctx, p, "Proposal", records.Change{ID: node.ID, Values: node.Values})
		if err != nil {
			t.Fatal(err)
		}
		saved, err := repo.Get(ctx, p, "Proposal", row.ID)
		if err != nil {
			t.Fatal(err)
		}
		check(saved.RuleStates, false)
	}
}

func TestDynamicEditabilityWriteChannels(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
 "initial":{"type":"short_text","settings":{"editability":"read_only_after_create"}},
 "manual":{"type":"short_text","settings":{"rules":{"editable":[{"field":"name","op":"eq","value":"QA"}]}}},
 "locked":{"type":"short_text","settings":{"editability":"read_only","rules":{"editable":[{"field":"name","op":"eq","value":"QA"}]}}},
 "external":{"type":"short_text","settings":{"editability":"api_only","rules":{"editable":[{"field":"name","op":"eq","value":"QA"}]}}}
 }}`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Writer", "key": "writer", "users": []any{map[string]any{"id": api.SubjectID}}})
	var grants []records.RoleGrant
	for _, action := range []string{"read", "create", "update"} {
		grants = append(grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
	}
	if err := repo.publishACL(ctx, admin, "Proposal", records.ObjectACL{Grants: grants}); err != nil {
		t.Fatal(err)
	}
	for _, actor := range []iam.Principal{admin, api} {
		created := fCreate(t, repo, actor, "Proposal", map[string]any{"name": "Empty"})
		if _, err := repo.Update(ctx, actor, "Proposal", created.ID, records.Change{Version: created.Version, Values: map[string]any{"initial": "forbidden"}}); err == nil {
			t.Fatal("modified a creation-only value after saving an empty field")
		}
		filled := fCreate(t, repo, actor, "Proposal", map[string]any{"name": "Filled", "initial": "allowed"})
		if filled.Values["initial"] != "allowed" {
			t.Fatal("create rejected initial field")
		}

		for _, name := range []string{"Normal", "QA"} {
			for field, editable := range map[string]bool{"manual": name != "QA", "locked": name == "QA", "external": actor.KeyID != "" && name != "QA"} {
				row, err := repo.Create(ctx, actor, "Proposal", records.Change{Values: map[string]any{"name": name, field: "value"}})
				if field == "external" && actor.KeyID == "" {
					if !errors.Is(err, records.ErrForbidden) {
						t.Fatal("manual API-only write", err)
					}
				} else if !editable {
					expectDynamicIssue(t, err, field, "not_editable")
				} else if err != nil || row.Values[field] != "value" {
					t.Fatalf("%s %s API=%t: %v, %v", field, name, actor.KeyID != "", row.Values, err)
				}
			}
		}
	}
}
