package postgres

import (
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestLiveClockInputs(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"fields":{
			"day":{"type":"date"},
			"clockDay":{"type":"expression","settings":{"expressionTemplate":{"source":"TODAY()"}}},
			"peers":{"type":"relation_many"},
			"summary":{"type":"rollup","settings":{"calculation":{"path":"peers","aggregate":"count","filter":{"op":"not","args":[{"field":"clockDay","op":"isNull"}]}}}},
			"note":{"type":"short_text","settings":{"rules":{"visible":[{"field":"createdAt","op":"lt","value":{"context":"now"}}]}}},
			"stage":{"type":"enum","settings":{"options":["a","b"],"optionRules":[{"conditions":[{"field":"day","op":"lt","value":{"context":"today","timeZone":"Europe/Moscow"}}],"optionKeys":["b"]}]}}
		},"relations":{"peers":{"targets":["Note"]}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	tx := &recordTx{recordModel: newRecordModel(catalog), decisions: map[string]metadata.RecordAccess{"Note": {Admin: true}}, evaluationTime: time.Unix(1, 0)}
	if tx.ruleError != nil {
		t.Fatal(tx.ruleError)
	}
	for _, tc := range []struct {
		field, filter string
		clock         bool
	}{
		{"name", `name = "$context.now"`, false},
		{"name", `not (day > $context.today or name isNull)`, true},
		{"name", `createdAt <= $context.now`, true},
		{"summary", "", true},
		{"name", "summary > 0", true},
		{"note", "", true},
		{"stage", "", true},
	} {
		plan := selection{fields: map[string]bool{tc.field: true}}
		if _, err := tx.queryFilter("Note", nil, tc.filter, &plan); err != nil {
			t.Fatal(tc, err)
		}
		tx.enableLiveRules("Note", &plan)
		if plan.usesClock != tc.clock {
			t.Errorf("field=%s filter=%q: usesClock=%t", tc.field, tc.filter, plan.usesClock)
		}
	}
}

func TestLiveRuleStates(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{"fields":{
			"closed":{"type":"boolean"},
			"buyer":{"type":"relation","settings":{"rules":{"visible":[{"field":"closed","op":"eq","value":true}]}}},
			"note":{"type":"short_text","settings":{"rules":{
				"visible":[{"field":"closed","op":"eq","value":true}],
				"editable":[{"field":"buyer.active","op":"eq","value":true}]
			}}}
		},"relations":{"buyer":{"targets":["Client"]}}}`)},
		"definition/objects/Client.json": {Data: []byte(`{"fields":{"active":{"type":"boolean"}}}`)},
	})
	reader := discussionMember(t, repo, admin, "viewer@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Viewer", "key": "viewer", "users": []any{map[string]any{"id": reader.SubjectID}}})
	read := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"}
	publish := func(object string) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{read}}); err != nil {
			t.Fatal(err)
		}
	}
	publish("Order")
	publish("Client")
	buyer := fCreate(t, repo, admin, "Client", map[string]any{"name": "Buyer", "active": false})
	order := fCreate(t, repo, admin, "Order", map[string]any{"name": "First", "note": "saved", "closed": false, "buyerId": buyer.ID})
	empty := fCreate(t, repo, admin, "Order", map[string]any{"name": "Second", "closed": true, "buyerId": buyer.ID})
	sub := records.Subscription{Object: "Order", Query: &records.Query{Fields: []string{"note"}, RelatedFields: []string{"buyer.name"}}}
	check := func(visible, editable, allowed bool) {
		t.Helper()
		state, err := repo.LiveState(ctx, reader, sub, "", nil)
		if err != nil || state.Page == nil || len(state.Page.Items) != 2 {
			t.Fatal("expected current orders", state.Page, err)
		}
		for _, row := range state.Page.Items {
			value, present := row.Values["note"]
			if !present || len(row.Values) != 1 || len(row.RelatedValues) != 1 || row.RelatedValues["buyer.name"] != "Buyer" || len(row.RelationAccess) != 0 {
				t.Fatal("missing note or leaked predicate input", row)
			}
			if row.ID == order.ID && value != "saved" || row.ID == empty.ID && value != nil {
				t.Fatal("presentation changed a field value", row)
			}
			if !allowed {
				if len(row.RuleStates) != 0 {
					t.Fatal("state exposed a restricted predicate", row)
				}
				continue
			}
			note := row.RuleStates["note"]
			if len(row.RuleStates) != 1 || note.Visible == nil || *note.Visible != (visible && row.ID == order.ID) || note.Editable == nil || *note.Editable != editable {
				t.Fatal("wrong visibility, editability or unrelated hints", row)
			}
		}
		sub.After, sub.Sources = &state.Cursor, state.Sources
	}
	check(true, true, true)
	if _, err := repo.Update(ctx, admin, "Order", order.ID, records.Change{Version: order.Version, Values: map[string]any{"closed": true}}); err != nil {
		t.Fatal(err)
	}
	check(false, true, true)
	if _, err := repo.Update(ctx, admin, "Client", buyer.ID, records.Change{Version: buyer.Version, Values: map[string]any{"active": true}}); err != nil {
		t.Fatal(err)
	}
	check(false, false, true)
	page, err := repo.Query(ctx, reader, "Order", *sub.Query)
	if err != nil || len(page.Items) != 2 || len(page.Items[0].RuleStates) != 0 || len(page.Items[1].RuleStates) != 0 {
		t.Fatal("ordinary query changed", page, err)
	}
	read.FieldAccess = map[string]metadata.AccessLevel{"closed": metadata.AccessNone}
	publish("Order")
	sub.After, sub.Sources = nil, nil
	check(false, false, false)
}
