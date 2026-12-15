package schema

import (
	"encoding/json"
	"fmt"
	"testing"

	"mpcrm/internal/core/metadata"
)

func TestCapturedLookupRetypeProtectsValueAndState(t *testing.T) {
	catalog := func(path, mode string, stored bool) *metadata.Catalog {
		return loadCatalog(t, fmt.Sprintf(`{"fields":{"buyer":{"type":"relation"},"amount":{"type":"decimal"},"copy":{"type":"lookup","settings":{"materialized":%t,"calculation":{"path":%q,"mode":%q}}}},"relations":{"buyer":{"targets":["Payment"]}}}`, stored, path, mode))
	}
	before := catalog("buyer.name", "copy_once", true)
	prior, err := json.Marshal(before.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	model := func(c *metadata.Catalog) Model {
		m, err := Project(c)
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	table := ObjectTable("Payment")
	state := SnapshotColumn("copy")
	col := AttributeColumn("copy")
	if cols := model(before).Tables[table]; cols[state] != "jsonb" || cols[col] != "text" {
		t.Fatal(cols)
	}
	for _, after := range []*metadata.Catalog{catalog("buyer.name", "sync", false), catalog("buyer.name", "copy_on_relation_change", true), catalog("createdBy.name", "copy_once", true)} {
		if _, err := prepareColumns(model(before), prior, model(after), after, before.Digest(), nil); err == nil {
			t.Fatal("reinterpreted a captured value")
		}
	}
	after := catalog("buyer.amount", "copy_once", true)
	confirmation := []metadata.RetypeConfirmation{{Object: "Payment", Field: "copy", From: "text", To: "decimal", Irreversible: true}}
	if _, err := prepareColumns(model(before), prior, model(after), after, "", confirmation); err == nil {
		t.Fatal("unbound approval accepted")
	}
	prev, next := model(before), model(after)
	renames, err := prepareColumns(prev, prior, next, after, before.Digest(), confirmation)
	if err != nil || len(renames) != 2 {
		t.Fatal(renames, err)
	}
	for _, rename := range renames {
		if prev.Tables[table][rename.From] != "" || next.Tables[table][rename.To] != model(before).Tables[table][rename.From] {
			t.Fatal(rename)
		}
	}
	if next.Tables[table][col] != "numeric" || next.Tables[table][state] != "jsonb" {
		t.Fatal(next.Tables[table])
	}
	if _, err := Plan(prev, next); err != nil {
		t.Fatal(err)
	}
}

func TestVirtualResultChangeProtectsStoredConsumer(t *testing.T) {
	catalog := func(source string) *metadata.Catalog {
		return loadCatalog(t, fmt.Sprintf(`{"fields":{"current":{"type":"expression","settings":{"expressionTemplate":{"source":%q}}},"saved":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{current}"}}}}}`, source))
	}
	before, after := catalog("1 + 2"), catalog("Sum {{ 1 + 2 }}")
	prior, err := json.Marshal(before.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	prev, err := Project(before)
	if err != nil {
		t.Fatal(err)
	}
	next, err := Project(after)
	if err != nil {
		t.Fatal(err)
	}
	if prev.Tables[ObjectTable("Payment")][AttributeColumn("current")] != "" || next.Tables[ObjectTable("Payment")][AttributeColumn("current")] != "" {
		t.Fatal("virtual calculation has a column")
	}
	_, err = prepareColumns(prev, prior, next, after, before.Digest(), nil)
	if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Field != "saved" || issue.Code != "migration_required" {
		t.Fatal(issue, err)
	}
}
